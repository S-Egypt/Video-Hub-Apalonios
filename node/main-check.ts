/**
 * "Is this new file already in my library?"
 *
 * For each picked file (nothing is imported or written to the hub):
 *   1. hub hash (same sampling the import uses)  -> identical file / the very same file
 *   2. in-memory fingerprint of the new file, matched against the library's stored fingerprints
 *      -> re-encodes / lower resolution copies, clips of longer videos, longer videos containing a library clip
 */

import * as path from 'path';
const fs = require('fs');

import { GLOBALS } from './main-globals';
import { acceptableFiles } from './main-filenames';
import { extractMetadataAsync } from './main-support';
import { computeFingerprint, setCancelFlag } from './main-fingerprint';
import {
  FrameIndex, loadFingerprints, paramsFor, votesToMatches, yieldToEventLoop, gridsCompatible, Loaded, Vid
} from './main-duplicates';
import type {
  CheckMatch, CheckProgress, CheckRelation, CheckResult, CheckSettings, FpJobItem
} from '../interfaces/duplicates.interface';
import type { DupMatch } from '../interfaces/duplicates.interface';

let cancelled = false;
let running = false;
let pauseRequested = false;

function waitWhilePaused(): Promise<void> {
  return new Promise((resolve) => {
    const check = () => { if (!pauseRequested || cancelled) { resolve(); return; } setTimeout(check, 150); };
    check();
  });
}

export function pauseCheck(): void { pauseRequested = true; send('check-paused', true); }
export function resumeCheck(): void { pauseRequested = false; send('check-paused', false); }

function send(channel: string, ...args: any[]): void {
  try { GLOBALS.angularApp.sender.send(channel, ...args); } catch (e) { /* window gone */ }
}

export function cancelCheck(): void {
  cancelled = true;
  pauseRequested = false;
  setCancelFlag(true);
}

/**
 * Turn picked files / dropped folders into a flat list of video files
 */
export async function expandPaths(paths: string[]): Promise<string[]> {
  const exts = new Set<string>([...acceptableFiles, ...GLOBALS.additionalExtensions].map((e: string) => e.toLowerCase()));
  const out: string[] = [];
  const seen = new Set<string>();
  const LIMIT = 20000;

  const isVideo = (f: string) => exts.has(path.extname(f).slice(1).toLowerCase());

  const walk = async (p: string): Promise<void> => {
    if (out.length >= LIMIT) { return; }
    let st;
    try { st = await fs.promises.stat(p); } catch (e) { return; }
    if (st.isDirectory()) {
      let entries: any[] = [];
      try { entries = await fs.promises.readdir(p, { withFileTypes: true }); } catch (e) { return; }
      for (const e of entries) { await walk(path.join(p, e.name)); }
    } else if (st.isFile() && isVideo(p) && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  };

  for (const p of paths) { await walk(p); }
  return out;
}

function norm(p: string): string {
  const n = path.normalize(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

export async function checkFiles(paths: string[], items: FpJobItem[], settings: CheckSettings): Promise<void> {

  if (running) { return; }
  running = true;
  cancelled = false;
  pauseRequested = false;
  setCancelFlag(false);

  const progress = (done: number, current: string, stage: CheckProgress['stage']) =>
    send('check-progress', { done, total: paths.length, current, stage, paused: pauseRequested } as CheckProgress);

  try {
    progress(0, '', 'preparing');

    // ---- library lookups
    const byHash = new Map<string, number[]>();
    const info = new Map<number, FpJobItem>();
    const fullPathOf = new Map<number, string>();
    items.forEach((it: FpJobItem) => {
      info.set(it.idx, it);
      const arr = byHash.get(it.hash);
      if (arr) { arr.push(it.idx); } else { byHash.set(it.hash, [it.idx]); }
      const src = GLOBALS.selectedSourceFolders[it.inputSource];
      if (src) { fullPathOf.set(it.idx, norm(path.join(src.path, it.partialPath, it.fileName))); }
    });

    // ---- library fingerprints (one representative per identical hash)
    const reps: FpJobItem[] = [];
    byHash.forEach((idxs: number[]) => { reps.push(info.get(idxs[0])); });
    const L: Loaded | null = await loadFingerprints(reps);
    if (!L) { send('check-finished', { cancelled: true, indexed: 0, libraryTotal: reps.length }); return; }

    const usable = L.vids.filter((v: Vid) => v.count > 0);
    // the library can hold several kinds of sampling: fixed intervals, and "N samples spread over the video"
    const intervals = Array.from(new Set<number>(usable.filter((v: Vid) => v.adaptive === 0).map((v: Vid) => v.interval)));
    const adaptiveCounts = Array.from(new Set<number>(usable.filter((v: Vid) => v.adaptive > 0).map((v: Vid) => v.adaptive)));

    let index: FrameIndex | null = null;
    if (usable.length > 0) {
      index = new FrameIndex(L, paramsFor(settings.sensitivity));
      await index.build();
    }

    // ---- every picked file
    for (let n = 0; n < paths.length; n++) {
      if (cancelled) { break; }
      if (pauseRequested) { await waitWhilePaused(); if (cancelled) { break; } }
      const file = paths[n];
      const result: CheckResult = {
        path: file, fileName: path.basename(file), size: 0, duration: 0, width: 0, height: 0,
        status: 'unique', matches: [],
      };

      try {
        progress(n, result.fileName, 'reading');
        const meta = await extractMetadataAsync(file, GLOBALS.screenshotSettings);
        result.size = meta.fileSize; result.duration = meta.duration; result.width = meta.width; result.height = meta.height;

        // 1) identical content / the very same file
        const exact = byHash.get(meta.hash);
        let sameFile = false;
        if (exact) {
          exact.forEach((idx: number) => {
            const same = fullPathOf.get(idx) === norm(file);
            if (same) { sameFile = true; }
            result.matches.push({
              idx, relation: same ? 'same-file' : 'identical', seconds: meta.duration, similarity: 1,
              newStart: 0, newEnd: meta.duration, existingStart: 0, existingEnd: meta.duration,
            });
          });
        }

        // 2) look-alikes through fingerprints (skipped when we already know it is the same file)
        if (!sameFile && !exact) {
          if (!index) {
            result.note = 'The library has no fingerprints yet – only exact copies can be detected. Run "Index videos" first.';
          } else if (meta.duration <= 0) {
            result.note = 'Could not read the duration, so only exact copies were checked.';
          } else {
            progress(n, result.fileName, 'fingerprinting');
            const found = new Map<string, CheckMatch>();

            const addMatches = (matches: DupMatch[], interval: number) => {
              matches.forEach((m: DupMatch) => {
                const lib = info.get(m.b);
                const libDur = Math.max(1, lib ? lib.duration : 1);
                const slack = Math.min(2 * interval, 8);  // first / last sampled frame of a shared part is often lost
                const coverNew = (m.seconds + slack) / Math.max(1, meta.duration);
                const coverLib = (m.seconds + slack) / libDur;
                let relation: CheckRelation;
                if (coverNew >= 0.85 && coverLib >= 0.85) { relation = 'copy'; }
                else if (coverNew >= 0.85) { relation = 'part-of-existing'; }
                else if (coverLib >= 0.85) { relation = 'contains-existing'; }
                else { relation = 'overlap'; }

                const key = m.b + '|' + relation;
                const prev = found.get(key);
                if (!prev || m.seconds > prev.seconds || (m.seconds === prev.seconds && m.similarity > prev.similarity)) {
                  found.set(key, {
                    idx: m.b, relation, seconds: m.seconds, similarity: m.similarity,
                    newStart: m.aStart, newEnd: m.aEnd, existingStart: m.bStart, existingEnd: m.bEnd,
                  });
                }
              });
            };

            const toArrays = (fp: Uint32Array) => {
              const count = fp.length / 2;
              const qHi = new Uint32Array(count), qLo = new Uint32Array(count);
              for (let i = 0; i < count; i++) { qHi[i] = fp[i * 2]; qLo[i] = fp[i * 2 + 1]; }
              return { qHi, qLo, count };
            };

            // (a) library videos sampled every N seconds
            for (const interval of intervals) {
              // The library was sampled on a fixed time grid. A clip cut from the middle of a video starts at an
              // arbitrary point, so its frames fall between the library's sample points. Sample the NEW file at
              // several time offsets; the best aligned one lines up with the grid (<= ~0.5 s apart).
              const phases = Math.max(1, Math.min(5, Math.round(interval)));
              for (let ph = 0; ph < phases; ph++) {
                if (cancelled) { break; }
                const shift = ph * interval / phases;
                const fp = await computeFingerprint(file, meta.duration, interval, shift);
                if (!fp) { break; }                       // cancelled
                const { qHi, qLo, count } = toArrays(fp);

                progress(n, result.fileName, 'matching');
                const votes = index.votesFor(
                  qHi, qLo, 0, count,
                  (vb: number) => L.vids[vb].count === 0 || !gridsCompatible({ interval, adaptive: 0 }, L.vids[vb])
                );
                // short files must still be able to match: shrink the minimum shared length to their size
                const minSection = Math.min(settings.minSectionSeconds, Math.max(2 * interval, meta.duration * 0.8));
                addMatches(votesToMatches(-1, interval, meta.duration, votes, L.vids, minSection, shift), interval);
                await yieldToEventLoop();
              }
            }

            // (b) long library videos sampled N times over their whole length: the new file is sampled the same way,
            //     so equal moments line up (finds the same video again, e.g. another encode; not clips of it)
            for (const N of adaptiveCounts) {
              if (cancelled) { break; }
              const interval = meta.duration / N;
              const fp = await computeFingerprint(file, meta.duration, interval, 0, N);
              if (!fp) { break; }
              const { qHi, qLo, count } = toArrays(fp);

              progress(n, result.fileName, 'matching');
              const votes = index.votesFor(
                qHi, qLo, 0, count,
                (vb: number) => L.vids[vb].count === 0 || !gridsCompatible({ interval, adaptive: N }, L.vids[vb])
              );
              const minSection = Math.min(settings.minSectionSeconds, Math.max(2 * interval, meta.duration * 0.8));
              addMatches(votesToMatches(-1, interval, meta.duration, votes, L.vids, minSection, 0), interval);
              await yieldToEventLoop();
            }

            // a strong relation to a library video makes weaker partial-overlap hits for the same video noise
            const strong = new Set<number>();
            found.forEach((m: CheckMatch) => { if (m.relation !== 'overlap') { strong.add(m.idx); } });
            found.forEach((m: CheckMatch) => {
              if (m.relation === 'overlap' && strong.has(m.idx)) { return; }
              result.matches.push(m);
            });

            const unindexed = reps.length - usable.length;
            if (unindexed > 0 && result.matches.length === 0) {
              result.note = unindexed + ' library videos have no fingerprint yet and could not be compared.';
            }
          }
        }

        // order: strongest relation first, then longest shared part
        const rank: { [k: string]: number } = {
          'same-file': 0, identical: 1, copy: 2, 'part-of-existing': 3, 'contains-existing': 4, overlap: 5
        };
        result.matches.sort((a: CheckMatch, b: CheckMatch) => rank[a.relation] - rank[b.relation] || b.seconds - a.seconds);

        result.status = result.matches.length === 0 ? 'unique'
          : result.matches.some((m: CheckMatch) => m.relation !== 'overlap') ? 'duplicate' : 'possible';

      } catch (e) {
        result.status = 'error';
        result.note = 'Could not read this file.';
      }

      if (cancelled) { break; }
      send('check-result', result);
      progress(n + 1, result.fileName, 'reading');
      await yieldToEventLoop();
    }

    send('check-finished', {
      cancelled, indexed: usable.length, libraryTotal: reps.length
    });

  } catch (err) {
    send('check-error', String(err && (err as any).message || err));
  } finally {
    running = false;
    setCancelFlag(false);
  }
}
