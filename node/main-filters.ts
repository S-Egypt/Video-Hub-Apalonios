/**
 * Folder filters that need the video to be read: minimum length and frame rate.
 *
 * Length and frame rate are only known after reading the file (ffprobe), and a file that does not pass is NOT imported -- so
 * without a memory it would be read again at every scan. The values of rejected files are remembered in the hub's folder:
 *
 *     vha-<hubName>/length-cache.json      { "<full path>": { s: size, m: modified, d: seconds, f: frame rate } }
 *
 * An entry is only trusted while size and modification time are unchanged. Cached values are re-checked against the
 * CURRENT filters, so loosening a filter imports those files again without reading them a second time.
 */

import * as path from 'path';
const fs = require('fs');
const execFile = require('child_process').execFile;

const ffprobePath: string = require('@ffprobe-installer/ffprobe').path.replace('app.asar', 'app.asar.unpacked');

import { GLOBALS } from './main-globals';
import { passesFps } from '../interfaces/folder-extract';
import type { FolderFilters } from '../interfaces/folder-extract';

interface Entry { s: number; m: number; d: number; f?: number; }

let cache: Map<string, Entry> | null = null;
let cacheFile = '';
let saveTimer: any = null;

function cachePath(): string {
  return path.join(GLOBALS.selectedOutputFolder, 'vha-' + GLOBALS.hubName, 'length-cache.json');
}

async function ensureCache(): Promise<Map<string, Entry>> {
  const file = cachePath();
  if (cache && cacheFile === file) { return cache; }

  cacheFile = file;
  cache = new Map<string, Entry>();
  try {
    const raw = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    Object.keys(raw).forEach((k: string) => cache!.set(k, raw[k]));
  } catch (e) { /* no cache yet */ }
  return cache;
}

function scheduleSave(): void {
  if (saveTimer) { return; }
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    if (!cache) { return; }
    const obj: { [k: string]: Entry } = {};
    cache.forEach((v: Entry, k: string) => { obj[k] = v; });
    try {
      await fs.promises.mkdir(path.dirname(cacheFile), { recursive: true });
      await fs.promises.writeFile(cacheFile + '.tmp', JSON.stringify(obj));
      await fs.promises.rename(cacheFile + '.tmp', cacheFile);
    } catch (e) { /* the cache is only an optimisation */ }
  }, 4000);
}

/** length (rounded, like the hub stores it) and frame rate (same rule as the hub: r_frame_rate of the first video stream) */
function probeQuick(fullPath: string): Promise<{ duration: number, fps: number }> {
  return new Promise((resolve) => {
    execFile(
      ffprobePath,
      ['-v', 'error', '-select_streams', 'V:0', '-show_entries', 'stream=r_frame_rate:format=duration', '-of', 'json', fullPath],
      { timeout: 30000, windowsHide: true },
      (err: any, out: string) => {
        let duration = 0, fps = 0;
        try {
          const j = JSON.parse(out || '{}');
          const d = parseFloat(j.format && j.format.duration);
          duration = isFinite(d) && d > 0 ? Math.round(d) : 0;
          const r = j.streams && j.streams[0] && j.streams[0].r_frame_rate;
          if (r) {
            const parts = String(r).split('/');
            const v = Number(parts[0]) / Number(parts[1] === undefined ? 1 : parts[1]);
            fps = isFinite(v) && v > 0 ? Math.round(v) : 0;
          }
        } catch (e) { /* unreadable: unknown values never exclude a file */ }
        resolve(err && !out ? { duration: 0, fps: 0 } : { duration, fps });
      }
    );
  });
}

/**
 * true  = the file passes the minimum length and frame rate filters (values that cannot be read never exclude a file)
 * false = it does not
 */
export async function passesProbeFilters(fullPath: string, minSeconds: number, filters: FolderFilters): Promise<boolean> {
  const c = await ensureCache();
  const fpsRule = (filters.minFps || 0) > 0 || (filters.maxFps || 0) > 0;

  let st;
  try { st = await fs.promises.stat(fullPath); } catch (e) { return true; }

  const cached = c.get(fullPath);
  let duration: number, fps: number;

  if (cached && cached.s === st.size && cached.m === Math.round(st.mtimeMs) && (cached.f !== undefined || !fpsRule)) {
    duration = cached.d; fps = cached.f || 0;
  } else {
    const p = await probeQuick(fullPath);
    duration = p.duration; fps = p.fps;
  }

  const lengthOk = !(minSeconds > 0) || !(duration > 0) || duration >= minSeconds;
  const ok = lengthOk && passesFps(fps, filters);

  if (!ok) {
    c.set(fullPath, { s: st.size, m: Math.round(st.mtimeMs), d: duration, f: fps });
    scheduleSave();
  } else if (c.has(fullPath)) {
    c.delete(fullPath);                                   // allowed now
    scheduleSave();
  }
  return ok;
}
