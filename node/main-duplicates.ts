/**
 * Duplicate finder working purely on the stored fingerprints (works with offline drives).
 *
 *  1. exact   - items sharing the same hub hash
 *  2. copies / sections - every sampled frame hash is put in a small multi-band inverted index.
 *     Frame pairs within a Hamming distance vote for a (videoA, videoB, time-offset) "diagonal".
 *     A diagonal with enough votes is a shared section; if it covers most of the shorter video
 *     it is reported as a copy, otherwise as a section.
 *
 * The same index is used to check NEW files (not in the library) against the library, see `main-check.ts`.
 *
 * Memory: ~8 bytes per sampled frame + (bands * 4) bytes per frame for the index. No per-pair tables
 * are kept - votes are tallied for one video at a time and discarded.
 */

import * as fs from 'fs';
import { GLOBALS } from './main-globals';
import { fingerprintPath, FP_HEADER_BYTES, FP_MAGIC } from './main-fingerprint';
import type {
  FpJobItem, DupSettings, DupMatch, DupGroup, DupProgress, DupSummary
} from '../interfaces/duplicates.interface';

let cancelRequested = false;
let running = false;
let pauseRequested = false;

export function cancelDuplicateSearch(): void {
  cancelRequested = true;
  pauseRequested = false;
}

/** pause / resume the search loop (it finishes the video it is comparing right now) */
export function pauseDuplicateSearch(): void { pauseRequested = true; send('dup-paused', true); }
export function resumeDuplicateSearch(): void { pauseRequested = false; send('dup-paused', false); }

function waitWhilePaused(): Promise<void> {
  return new Promise((resolve) => {
    const check = () => { if (!pauseRequested || cancelRequested) { resolve(); return; } setTimeout(check, 150); };
    check();
  });
}

export function isCancelRequested(): boolean { return cancelRequested; }
export function resetCancel(): void { cancelRequested = false; }

function send(channel: string, ...args: any[]): void {
  try { GLOBALS.angularApp.sender.send(channel, ...args); } catch (e) { /* window gone */ }
}

export function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function popcount32(v: number): number {
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0F0F0F0F) * 0x01010101) >>> 24;
}

function bandBits(hi: number, lo: number, start: number, len: number): number {
  const mask = (1 << len) - 1;
  if (start + len <= 32) { return (lo >>> start) & mask; }
  if (start >= 32) { return (hi >>> (start - 32)) & mask; }
  return ((lo >>> start) | (hi << (32 - start))) & mask;
}

export interface Params { hamMax: number; bits: number; bands: number; bucketCap: number; }

export function paramsFor(sensitivity: DupSettings['sensitivity']): Params {
  switch (sensitivity) {
    case 'strict': return { hamMax: 6,  bits: 16, bands: 4, bucketCap: 4000 };
    case 'loose':  return { hamMax: 14, bits: 10, bands: 6, bucketCap: 1500 };
    default:       return { hamMax: 10, bits: 12, bands: 5, bucketCap: 3000 };
  }
}

export interface Vid { idx: number; start: number; count: number; interval: number; duration: number; adaptive: number; }

/**
 * Two videos can only be compared when their frames come from the same kind of grid:
 *   - both sampled every N seconds, with the same N
 *   - or both sampled with the same fixed number of samples (long videos) and about the same length, so that
 *     the n-th sample of one shows the same moment as the n-th sample of the other
 */
export function gridsCompatible(a: { interval: number, adaptive: number }, b: { interval: number, adaptive: number }): boolean {
  if (a.adaptive !== b.adaptive) { return false; }
  if (a.adaptive > 0) { return Math.abs(a.interval - b.interval) <= 0.03 * Math.max(a.interval, b.interval); }
  return a.interval === b.interval;
}

export interface Loaded {
  hi: Uint32Array;
  lo: Uint32Array;
  vidOf: Uint32Array;
  vids: Vid[];
  missing: number;      // items without a usable fingerprint file
  totalFrames: number;
}

/**
 * Read the fingerprint files of `reps` into a few big typed arrays (8 bytes / frame + 4 for the video id)
 */
export async function loadFingerprints(
  reps: FpJobItem[],
  progress?: (done: number, total: number) => void
): Promise<Loaded | null> {

  const sizes: number[] = [];
  const present: FpJobItem[] = [];
  let totalFrames = 0;
  let missing = 0;

  for (let i = 0; i < reps.length; i++) {
    try {
      const st = await fs.promises.stat(fingerprintPath(reps[i].hash, reps[i].profile));
      const n = Math.floor((st.size - FP_HEADER_BYTES) / 8);
      if (n > 0) { present.push(reps[i]); sizes.push(n); totalFrames += n; } else { missing++; }
    } catch (e) { missing++; }
  }

  const hi = new Uint32Array(totalFrames);
  const lo = new Uint32Array(totalFrames);
  const vidOf = new Uint32Array(totalFrames);
  const vids: Vid[] = [];
  let cursor = 0;

  for (let i = 0; i < present.length; i++) {
    if (cancelRequested) { return null; }
    const buf = await fs.promises.readFile(fingerprintPath(present[i].hash, present[i].profile));
    if (buf.toString('ascii', 0, 4) !== FP_MAGIC) {
      missing++;
      vids.push({ idx: present[i].idx, start: cursor, count: 0, interval: 5, duration: 0, adaptive: 0 });
      continue;
    }
    const duration = buf.readUInt32LE(8);
    const adaptive = buf.readUInt16LE(6);
    const interval = adaptive > 0 && duration > 0 ? duration / adaptive : buf.readUInt16LE(4) / 10;
    const n = Math.min(sizes[i], buf.readUInt32LE(12));
    vids.push({ idx: present[i].idx, start: cursor, count: n, interval, duration, adaptive });
    for (let k = 0; k < n; k++) {
      hi[cursor + k] = buf.readUInt32LE(FP_HEADER_BYTES + k * 8);
      lo[cursor + k] = buf.readUInt32LE(FP_HEADER_BYTES + k * 8 + 4);
      vidOf[cursor + k] = i;
    }
    cursor += sizes[i];  // keep layout consistent with the pre-computed size
    if (i % 200 === 0) { if (progress) { progress(i, present.length); } await yieldToEventLoop(); }
  }

  return { hi, lo, vidOf, vids, missing, totalFrames };
}

/**
 * Multi-band inverted index over all frame hashes
 */
export class FrameIndex {

  private bucketStart: Uint32Array[] = [];
  private entries: Uint32Array[] = [];
  private bandOfF: number[];

  constructor(private L: Loaded, private P: Params) {
    this.bandOfF = new Array<number>(P.bands);
  }

  async build(progress?: (done: number, total: number) => void): Promise<void> {
    const { hi, lo, totalFrames } = this.L;
    const bucketCount = 1 << this.P.bits;

    for (let b = 0; b < this.P.bands; b++) {
      const counts = new Uint32Array(bucketCount + 1);
      for (let f = 0; f < totalFrames; f++) {
        if (hi[f] === 0 && lo[f] === 0) { continue; }
        counts[bandBits(hi[f], lo[f], b * this.P.bits, this.P.bits) + 1]++;
      }
      for (let k = 0; k < bucketCount; k++) { counts[k + 1] += counts[k]; }
      const ent = new Uint32Array(counts[bucketCount]);
      const fill = counts.slice(0, bucketCount);
      for (let f = 0; f < totalFrames; f++) {
        if (hi[f] === 0 && lo[f] === 0) { continue; }
        ent[fill[bandBits(hi[f], lo[f], b * this.P.bits, this.P.bits)]++] = f;
      }
      this.bucketStart.push(counts);
      this.entries.push(ent);
      if (progress) { progress(b + 1, this.P.bands); }
      await yieldToEventLoop();
    }
  }

  /**
   * Find all library frames close to the query frames.
   * Query frames are qHi/qLo[qFrom .. qFrom + qCount). `skip(vb)` excludes library videos.
   * Returns votes: key = vb * 16384 + (diag + 8192)  ->  [count, minQueryPos, maxQueryPos, sumHamming]
   */
  votesFor(
    qHi: Uint32Array, qLo: Uint32Array, qFrom: number, qCount: number,
    skip: (vb: number) => boolean
  ): Map<number, number[]> {

    const { hi, lo, vidOf, vids } = this.L;
    const P = this.P;
    const votes = new Map<number, number[]>();
    const bandOfF = this.bandOfF;

    for (let k = 0; k < qCount; k++) {
      const fh = qHi[qFrom + k], fl = qLo[qFrom + k];
      if (fh === 0 && fl === 0) { continue; }

      for (let b = 0; b < P.bands; b++) { bandOfF[b] = bandBits(fh, fl, b * P.bits, P.bits); }

      for (let b = 0; b < P.bands; b++) {
        const key = bandOfF[b];
        const from = this.bucketStart[b][key];
        const to = this.bucketStart[b][key + 1];
        if (to - from > P.bucketCap) { continue; } // too common (logos, black frames, ...)
        const ent = this.entries[b];

        for (let e = from; e < to; e++) {
          const g = ent[e];
          const vb = vidOf[g];
          if (skip(vb)) { continue; }
          const ham = popcount32(fh ^ hi[g]) + popcount32(fl ^ lo[g]);
          if (ham > P.hamMax) { continue; }

          // count a frame pair only in the first band where it collides
          let seenBefore = false;
          for (let pb = 0; pb < b; pb++) {
            if (bandBits(hi[g], lo[g], pb * P.bits, P.bits) === bandOfF[pb]) { seenBefore = true; break; }
          }
          if (seenBefore) { continue; }

          const diag = (g - vids[vb].start) - k;
          if (diag < -8191 || diag > 8191) { continue; }
          const vkey = vb * 16384 + diag + 8192;
          const rec = votes.get(vkey);
          if (rec) {
            rec[0]++; if (k < rec[1]) { rec[1] = k; } if (k > rec[2]) { rec[2] = k; } rec[3] += ham;
          } else {
            votes.set(vkey, [1, k, k, ham]);
          }
        }
      }
    }
    return votes;
  }
}

/**
 * Turn raw votes into matches between the query video (idx `qIdx`) and library videos.
 */
export function votesToMatches(
  qIdx: number, qInterval: number, qDuration: number,
  votes: Map<number, number[]>, vids: Vid[], minSectionSeconds: number,
  qShift: number = 0          // the query was sampled `qShift` seconds later than the library grid
): DupMatch[] {

  const out: DupMatch[] = [];
  const minFrames = Math.max(3, Math.ceil(minSectionSeconds / qInterval));

  const perVideo = new Map<number, number[]>();
  votes.forEach((_rec: number[], key: number) => {
    const vb = Math.floor(key / 16384);
    const arr = perVideo.get(vb);
    if (arr) { arr.push(key); } else { perVideo.set(vb, [key]); }
  });

  perVideo.forEach((keys: number[], vb: number) => {
    const vB = vids[vb];
    keys.sort((k1: number, k2: number) => votes.get(k2)[0] - votes.get(k1)[0]);
    const taken: number[] = [];
    const pairEdges: DupMatch[] = [];

    for (let q = 0; q < keys.length && taken.length < 3; q++) {
      const key = keys[q];
      if (taken.some((t: number) => Math.abs(t - key) <= 2)) { continue; }

      // merge neighbouring diagonals (+-1 frame jitter from sampling offsets)
      let count = 0, minA = 1e9, maxA = -1, sumHam = 0;
      for (let d = -1; d <= 1; d++) {
        const r = votes.get(key + d);
        if (!r) { continue; }
        count += r[0]; sumHam += r[3];
        if (r[1] < minA) { minA = r[1]; }
        if (r[2] > maxA) { maxA = r[2]; }
      }
      const span = maxA - minA + 1;
      if (count < minFrames || count / span < 0.4) { continue; }

      taken.push(key);
      const diag = (key % 16384) - 8192;
      const seconds = count * qInterval;
      const shorter = Math.max(1, Math.min(qDuration, vB.duration));
      const longer = Math.max(1, qDuration, vB.duration);
      const slack = Math.min(2 * qInterval, 8); // the first / last sampled frame of a shared part is often lost
      pairEdges.push({
        a: qIdx, b: vB.idx,
        aStart: minA * qInterval + qShift, aEnd: (maxA + 1) * qInterval + qShift,
        bStart: (minA + diag) * vB.interval, bEnd: (maxA + diag + 1) * vB.interval,
        seconds,
        similarity: Math.max(0, 1 - (sumHam / count) / 64),
        // 'copy' = the match covers (nearly) BOTH videos; if it only covers the shorter one it is a clip of the longer
        kind: (seconds + slack) / shorter >= 0.85 && (seconds + slack) / longer >= 0.85 ? 'copy' : 'section',
      });
    }

    // a whole-video copy already explains the pair; partial matches inside it are just noise
    const hasCopy = pairEdges.some((m: DupMatch) => m.kind === 'copy');
    pairEdges.forEach((m: DupMatch) => { if (!hasCopy || m.kind === 'copy') { out.push(m); } });
  });

  return out;
}

// ======================================================================================================
//   Whole-library search
// ======================================================================================================

export async function findDuplicates(items: FpJobItem[], settings: DupSettings): Promise<void> {

  if (running) { return; }
  running = true;
  cancelRequested = false;
  pauseRequested = false;
  const t0 = Date.now();

  const progress = (stage: DupProgress['stage'], d: number, t: number) =>
    send('dup-progress', { stage, done: d, total: t } as DupProgress);

  try {
    const groups: DupGroup[] = [];
    let nextGroupId = 1;

    // ---------------------------------------------------------------- exact
    const byHash = new Map<string, number[]>();
    items.forEach((it: FpJobItem) => {
      const arr = byHash.get(it.hash);
      if (arr) { arr.push(it.idx); } else { byHash.set(it.hash, [it.idx]); }
    });
    const exactGroupOf = new Map<number, number[]>();  // representative idx -> all idx with identical hash
    byHash.forEach((idxs: number[]) => { exactGroupOf.set(idxs[0], idxs); });

    if (!settings.copies && !settings.sections) {
      if (settings.exact) {
        exactGroupOf.forEach((idxs: number[]) => {
          if (idxs.length > 1) { groups.push({ id: nextGroupId++, kind: 'exact', members: idxs, matches: [] }); }
        });
      }
      send('dup-results', { groups, videosConsidered: items.length, videosWithoutFingerprint: 0, seconds: (Date.now() - t0) / 1000 } as DupSummary);
      return;
    }

    // ---------------------------------------------------------------- load + index
    const reps: FpJobItem[] = items.filter((it: FpJobItem) => exactGroupOf.has(it.idx));
    progress('loading', 0, reps.length);
    const L = await loadFingerprints(reps, (d, t) => progress('loading', d, t));
    if (!L) { send('dup-cancelled'); return; }

    const P = paramsFor(settings.sensitivity);
    const index = new FrameIndex(L, P);
    progress('indexing', 0, P.bands);
    await index.build((d, t) => progress('indexing', d, t));

    // ---------------------------------------------------------------- match, one video at a time
    const edges: DupMatch[] = [];
    progress('matching', 0, L.vids.length);

    for (let a = 0; a < L.vids.length; a++) {
      if (cancelRequested) { send('dup-cancelled'); return; }
      if (pauseRequested) { await waitWhilePaused(); if (cancelRequested) { send('dup-cancelled'); return; } }
      const va = L.vids[a];
      if (va.count === 0) { continue; }

      const votes = index.votesFor(
        L.hi, L.lo, va.start, va.count,
        // each pair once, and only compare videos fingerprinted with the same interval
        (vb: number) => vb <= a || !gridsCompatible(va, L.vids[vb])
      );
      if (votes.size > 0) {
        votesToMatches(va.idx, va.interval, va.duration, votes, L.vids, settings.minSectionSeconds)
          .forEach((m: DupMatch) => edges.push(m));
      }

      if (a % 25 === 0) { progress('matching', a, L.vids.length); await yieldToEventLoop(); }
    }

    // ---------------------------------------------------------------- union edges into groups
    const parent = new Map<number, number>();
    const find = (x: number): number => {
      let r = x;
      while (parent.has(r) && parent.get(r) !== r) { r = parent.get(r); }
      return r;
    };
    const union = (x: number, y: number) => {
      if (!parent.has(x)) { parent.set(x, x); }
      if (!parent.has(y)) { parent.set(y, y); }
      const rx = find(x), ry = find(y);
      if (rx !== ry) { parent.set(rx, ry); }
    };
    edges.forEach((m: DupMatch) => union(m.a, m.b));

    const comps = new Map<number, { members: Set<number>, matches: DupMatch[] }>();
    edges.forEach((m: DupMatch) => {
      const r = find(m.a);
      if (!comps.has(r)) { comps.set(r, { members: new Set<number>(), matches: [] }); }
      const c = comps.get(r);
      c.members.add(m.a); c.members.add(m.b); c.matches.push(m);
    });

    const usedInEdges = new Set<number>();
    comps.forEach((c) => {
      const members: number[] = [];
      c.members.forEach((m: number) => {
        usedInEdges.add(m);
        (exactGroupOf.get(m) || [m]).forEach((x: number) => members.push(x)); // add identical twins
      });
      const kind: DupGroup['kind'] = c.matches.every((m: DupMatch) => m.kind === 'copy') ? 'copy' : 'section';
      if (!c.matches.some((m: DupMatch) => (m.kind === 'copy' ? settings.copies : settings.sections))) { return; }
      groups.push({ id: nextGroupId++, kind, members, matches: c.matches });
    });

    if (settings.exact) {
      exactGroupOf.forEach((idxs: number[], rep: number) => {
        if (idxs.length > 1 && !usedInEdges.has(rep)) {
          groups.push({ id: nextGroupId++, kind: 'exact', members: idxs, matches: [] });
        }
      });
    }

    groups.sort((x: DupGroup, y: DupGroup) => y.members.length - x.members.length);
    progress('done', 1, 1);
    send('dup-results', {
      groups, videosConsidered: L.vids.filter((v: Vid) => v.count > 0).length, videosWithoutFingerprint: L.missing,
      seconds: (Date.now() - t0) / 1000
    } as DupSummary);

  } catch (err) {
    console.log('duplicate search failed', err);
    send('dup-error', String(err && (err as any).message || err));
  } finally {
    running = false;
  }
}
