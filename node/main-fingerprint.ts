/**
 * Video fingerprinting for duplicate detection (low RAM).
 *
 * For every video we grab one tiny 9x8 grayscale frame every N seconds (ffmpeg, fast seeking)
 * and turn each into a 64-bit "difference hash". The result is 8 bytes per sampled frame
 * (a 2h video at 5s => ~11 KB) stored in a sidecar file next to the hub's thumbnails:
 *
 *     vha-<hubName>/fingerprints/<fileHash>.fp
 *
 * Nothing is kept in the hub file or in the renderer's memory, and the files are readable
 * while the original drive is offline. No extra libraries are used - only the bundled ffmpeg.
 *
 * File layout (little endian):
 *   0   4 bytes  'VFP1'
 *   4   uint16   interval in tenths of a second
 *   6   uint16   adaptive sample count N (0 = samples every `interval`; N > 0 = exactly N samples spread over the video,
 *                 interval = duration / N, the interval field is then only a rounded hint)
 *   8   uint32   duration in seconds
 *   12  uint32   sample count N
 *   16  N * (uint32 hi, uint32 lo)  -- hash 0/0 means "flat / black frame, ignore"
 */

import * as path from 'path';
const fs = require('fs');
const os = require('os');
const spawn = require('child_process').spawn;
const async = require('async');

const ffmpegPath: string = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');

import { GLOBALS } from './main-globals';
import type { FpJobItem, FpSettings, FpProgress } from '../interfaces/duplicates.interface';
import { planSampling } from '../interfaces/folder-extract';
import type { SamplingSettings } from '../interfaces/folder-extract';

export const FP_MAGIC = 'VFP1';
export const FP_HEADER_BYTES = 16;
const BATCH_FRAMES = 16;            // frames fetched per ffmpeg process
const MAX_SAMPLES = 8000;           // hard cap per video
const PROCESS_TIMEOUT_MS = 90000;   // network drives can be slow

let fpQueue: any = null;
let cancelled = false;
const liveChildren: Set<any> = new Set();

let done = 0;
let total = 0;
let skippedOffline = 0;
let failed = 0;
let lastSent = 0;
let paused = false;

/**
 * The folder of one fingerprint set. The main set lives directly in `fingerprints/`; every named copy with its own
 * sampling parameters gets a sub-folder of the same name (so several sets can exist side by side).
 */
export function fingerprintFolder(profile?: string): string {
  const base = path.join(GLOBALS.selectedOutputFolder, 'vha-' + GLOBALS.hubName, 'fingerprints');
  const safe = safeProfile(profile);
  return safe ? path.join(base, safe) : base;
}

/** keep a fingerprint-set name usable as a folder name (no path separators, no reserved characters) */
export function safeProfile(profile: string): string {
  return String(profile || '').trim().replace(/[\\/:*?"<>|\x00-\x1f]/g, '').slice(0, 40);
}

export function fingerprintPath(fileHash: string, profile?: string): string {
  return path.join(fingerprintFolder(profile), fileHash + '.fp');
}

/** every named fingerprint set of this hub (the main set is not listed) */
export function listFingerprintSets(): Promise<string[]> {
  return new Promise((resolve) => {
    const base = path.join(GLOBALS.selectedOutputFolder, 'vha-' + GLOBALS.hubName, 'fingerprints');
    fs.readdir(base, { withFileTypes: true }, (err, entries: any[]) => {
      if (err) { resolve([]); return; }
      resolve(entries.filter((e) => e.isDirectory()).map((e) => e.name).sort());
    });
  });
}

function send(channel: string, ...args: any[]): void {
  try { GLOBALS.angularApp.sender.send(channel, ...args); } catch (e) { /* window gone */ }
}

function sendProgress(current: string, force?: boolean): void {
  const now = Date.now();
  if (!force && now - lastSent < 200) { return; }
  lastSent = now;
  const p: FpProgress = { done, total, skippedOffline, failed, current, paused };
  send('fp-progress', p);
}

/** Which of the given videos already have a fingerprint file (each one in its own fingerprint set)? */
export function countFingerprinted(items: { hash: string, profile?: string }[]): Promise<number> {
  return new Promise((resolve) => {
    const dir = new Map<string, Set<string>>();
    let left = 0;
    const register = (profile: string | undefined) => {
      const key = safeProfile(profile);
      if (dir.has(key)) { return; }
      dir.set(key, new Set());
      left++;
      fs.readdir(fingerprintFolder(key), (err, files: string[]) => {
        const have = dir.get(key);
        (files || []).forEach((f: string) => { if (f.endsWith('.fp')) { have.add(f.slice(0, -3)); } });
        if (--left === 0) { count(); }
      });
    };
    const count = () => {
      let n = 0;
      items.forEach((it) => {
        const key = safeProfile(it.profile);
        if (dir.has(key) && dir.get(key).has(it.hash)) { n++; }
      });
      resolve(n);
    };
    const profiles = new Set<string>();
    items.forEach((it) => { profiles.add(safeProfile(it.profile)); });
    if (!profiles.size) { resolve(0); return; }
    profiles.forEach(register);
  });
}

/** pause / resume the running indexing job (takes effect after the file that is being read right now) */
export function pauseFingerprinting(): void {
  paused = true;
  if (fpQueue) { fpQueue.pause(); }
  sendProgress('', true);
}

export function resumeFingerprinting(): void {
  paused = false;
  if (fpQueue) { fpQueue.resume(); }
  sendProgress('', true);
}

export function cancelFingerprinting(): void {
  cancelled = true;
  paused = false;
  if (fpQueue) { fpQueue.kill(); }
  liveChildren.forEach((c: any) => { try { c.kill(); } catch (e) { /* ignore */ } });
  liveChildren.clear();
  send('fp-finished', { cancelled: true });
}

export function startFingerprinting(items: FpJobItem[], settings: FpSettings): void {

  if (fpQueue) { fpQueue.kill(); }
  cancelled = false;
  paused = false;
  done = 0; total = items.length; skippedOffline = 0; failed = 0;

  fs.mkdirSync(fingerprintFolder(), { recursive: true });

  const interval = [2, 5, 10, 30, 60, 300].includes(settings.interval) ? settings.interval : 5;
  const globalSampling: SamplingSettings = {
    interval, longSamples: settings.longSamples || 0, longMinutes: settings.longMinutes || 40,
  };
  const workers = Math.max(1, Math.min(4, Math.floor(settings.workers) || 1));

  fpQueue = async.queue((item: FpJobItem, cb: () => void) => {
    if (cancelled) { cb(); return; }
    processOne(item, globalSampling).then(() => cb(), () => cb());
  }, workers);

  fpQueue.drain(() => {
    if (cancelled) { return; }
    sendProgress('', true);
    send('fp-finished', { cancelled: false });
  });

  if (items.length === 0) {
    send('fp-finished', { cancelled: false });
    return;
  }
  items.forEach((it: FpJobItem) => fpQueue.push(it));
}

async function processOne(item: FpJobItem, defaults: SamplingSettings): Promise<void> {

  const profile = safeProfile(item.profile);
  const out = fingerprintPath(item.hash, profile);
  const base = GLOBALS.selectedSourceFolders[item.inputSource];

  try {
    // the folder's own sampling wins over the global one
    const plan = planSampling(item.duration, item.sampling || defaults);

    // already done with the same sampling?
    const existing = await readHeader(out);
    if (existing && existing.adaptiveN === plan.adaptiveN &&
        Math.abs(existing.interval - plan.interval) < (plan.adaptiveN > 0 ? 1 : 0.05)) {
      done++; sendProgress(item.fileName); return;
    }

    if (!base) { skippedOffline++; done++; sendProgress(item.fileName); return; }
    const full = path.join(base.path, item.partialPath, item.fileName);

    if (!(await fileExists(full))) { skippedOffline++; done++; sendProgress(item.fileName); return; }

    sendProgress(item.fileName);

    const hashes = await computeFingerprint(full, item.duration, plan.interval, 0, plan.adaptiveN);
    if (!hashes) { return; }

    const buf = Buffer.alloc(FP_HEADER_BYTES + hashes.length * 4);
    buf.write(FP_MAGIC, 0, 'ascii');
    buf.writeUInt16LE(Math.min(65535, Math.round(plan.interval * 10)), 4);
    buf.writeUInt16LE(plan.adaptiveN, 6);
    buf.writeUInt32LE(Math.round(item.duration), 8);
    buf.writeUInt32LE(hashes.length / 2, 12);
    for (let i = 0; i < hashes.length; i++) { buf.writeUInt32LE(hashes[i], FP_HEADER_BYTES + i * 4); }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await fs.promises.writeFile(out + '.tmp', buf);
    await fs.promises.rename(out + '.tmp', out);
  } catch (e) {
    failed++;
  }
  done++;
  sendProgress(item.fileName);
}

/**
 * Fingerprint one video file in memory: [hi0, lo0, hi1, lo1, ...], one pair per sampled frame.
 * Returns null when cancelled. Used for the library index AND for checking new files.
 */
export async function computeFingerprint(
  fullPath: string, duration: number, interval: number, offset: number = 0, adaptiveN: number = 0
): Promise<Uint32Array | null> {
  const times: number[] = [];
  if (adaptiveN > 0) {
    // a fixed number of samples spread over the whole video (long videos): the middle of N equal parts
    const step = duration / adaptiveN;
    for (let k = 0; k < adaptiveN; k++) { times.push((k + 0.5) * step); }
  } else {
    for (let k = 0; ; k++) {
      const t = k * interval + interval / 2 + offset;
      if (t > duration - 0.3 || times.length >= MAX_SAMPLES) { break; }
      times.push(t);
    }
  }
  if (times.length === 0) { times.push(Math.max(0, duration / 2)); }

  const hashes = new Uint32Array(times.length * 2);
  for (let i = 0; i < times.length; i += BATCH_FRAMES) {
    if (cancelled) { return null; }
    const slice = times.slice(i, i + BATCH_FRAMES);
    hashes.set(await grabHashes(fullPath, slice), i * 2);
  }
  return cancelled ? null : hashes;
}

/** lets other modules (new-file check) use the same cancel flag */
export function setCancelFlag(v: boolean): void {
  cancelled = v;
  if (v) { liveChildren.forEach((c: any) => { try { c.kill(); } catch (e) { /* ignore */ } }); }
}

function fileExists(p: string): Promise<boolean> {
  return new Promise((resolve) => fs.access(p, fs.constants.F_OK, (err) => resolve(!err)));
}

export async function readHeader(p: string): Promise<{ interval: number, duration: number, count: number, adaptiveN: number } | null> {
  let handle;
  try {
    handle = await fs.promises.open(p, 'r');
    const b = Buffer.alloc(FP_HEADER_BYTES);
    await handle.read(b, 0, FP_HEADER_BYTES, 0);
    if (b.toString('ascii', 0, 4) !== FP_MAGIC) { return null; }
    const duration = b.readUInt32LE(8);
    const adaptiveN = b.readUInt16LE(6);
    const interval = adaptiveN > 0 && duration > 0 ? duration / adaptiveN : b.readUInt16LE(4) / 10;
    return { interval, duration, count: b.readUInt32LE(12), adaptiveN };
  } catch (e) {
    return null;
  } finally {
    if (handle) { await handle.close().catch(() => { /* ignore */ }); }
  }
}

/**
 * Get one dHash (hi, lo) per timestamp. On ffmpeg trouble, splits the batch so a single bad spot only costs one frame.
 */
async function grabHashes(file: string, times: number[]): Promise<Uint32Array> {
  const raw = await runFfmpeg(file, times);
  const result = new Uint32Array(times.length * 2);

  if (raw && raw.length === 72 * times.length) {
    for (let i = 0; i < times.length; i++) {
      const h = tileHash(raw, i, times.length);
      result[i * 2] = h[0];
      result[i * 2 + 1] = h[1];
    }
    return result;
  }

  if (times.length === 1 || cancelled) { return result; } // leave 0/0 => ignored frame

  const mid = Math.floor(times.length / 2);
  const a = await grabHashes(file, times.slice(0, mid));
  const b = await grabHashes(file, times.slice(mid));
  result.set(a, 0);
  result.set(b, mid * 2);
  return result;
}

/** dHash of tile `i` inside a (9*n) x 8 grayscale frame. Returns [hi, lo]; [0,0] when the tile is flat. */
function tileHash(raw: Buffer, i: number, n: number): [number, number] {
  const stride = 9 * n;
  let min = 255, max = 0;
  let hi = 0, lo = 0;
  for (let r = 0; r < 8; r++) {
    const rowStart = r * stride + i * 9;
    for (let c = 0; c < 8; c++) {
      const p = raw[rowStart + c];
      const q = raw[rowStart + c + 1];
      if (p < min) { min = p; }
      if (p > max) { max = p; }
      const bit = p > q ? 1 : 0;
      const bitIndex = r * 8 + c;           // 0..63
      if (bitIndex < 32) { lo = (lo | (bit << bitIndex)) >>> 0; }
      else { hi = (hi | (bit << (bitIndex - 32))) >>> 0; }
    }
  }
  if (max - min < 10) { return [0, 0]; }
  return [hi, lo];
}

function runFfmpeg(file: string, times: number[]): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const n = times.length;
    const args: string[] = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
    let filters = '';
    let labels = '';
    times.forEach((t: number, i: number) => {
      args.push('-threads', '1', '-ss', t.toFixed(2), '-i', file);
      filters += `[${i}:v:0]scale=9:8:flags=area,format=gray,setsar=1[v${i}];`;
      labels += `[v${i}]`;
    });
    filters += n > 1 ? `${labels}hstack=inputs=${n}[out]` : `[v0]null[out]`;
    args.push('-filter_complex', filters, '-map', '[out]', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1');

    let child;
    try {
      child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) {
      resolve(null);
      return;
    }
    liveChildren.add(child);
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (e) { /* ignore */ }

    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* ignore */ } }, PROCESS_TIMEOUT_MS);

    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size <= 72 * n + 1024) { chunks.push(d); } // never buffer more than a frame
    });
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      liveChildren.delete(child);
      resolve(ok ? Buffer.concat(chunks) : null);
    };
    child.on('error', () => finish(false));
    child.on('close', (code: number) => finish(code === 0));
  });
}
