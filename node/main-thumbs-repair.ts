/**
 * Create / re-create thumbnails, storyboards and preview clips -- for the whole hub or for ONE source folder.
 *
 *  - every folder has its own aspects (what it wants) and settings (heights, number of screenshots, clip length ...)
 *  - the job can name exactly which kinds to create (`kinds`) and which kinds to overwrite even if they exist
 *    (`overwrite`); everything else already extracted is left alone
 *  - uses the same robust extraction as the import (fallback seek positions, frame-by-frame storyboard,
 *    clips without audio, real duration re-probe); a failed overwrite never destroys the old file
 */

import * as path from 'path';
const fs = require('fs');
const async = require('async');

import { GLOBALS } from './main-globals';
import { extractAllWithResult } from './main-extract';
import { fingerprintPath } from './main-fingerprint';
import { resolveFolder, screensFor, noKinds } from '../interfaces/folder-extract';
import type { ExtractKinds, FolderScan } from '../interfaces/folder-extract';
import type { ImageElement } from '../interfaces/final-object.interface';
import type { ThumbJobItem, ThumbScan, ThumbProgress, ThumbFailure } from '../interfaces/duplicates.interface';

export interface RepairOptions {
  kinds?: ExtractKinds;          // what to create when missing (default: what each folder wants)
  overwrite?: ExtractKinds;      // what to re-create even when it exists (default: nothing)
  onlyInputSource?: number;      // limit the job to one source folder
}

let queue: any = null;
let cancelled = false;
let paused = false;
let lastProg: any = { done: 0, total: 0, created: 0, offline: 0, failed: 0, current: '' };

function send(channel: string, ...args: any[]): void {
  try { GLOBALS.angularApp.sender.send(channel, ...args); } catch (e) { /* window gone */ }
}

function outputFolder(): string {
  return path.join(GLOBALS.selectedOutputFolder, 'vha-' + GLOBALS.hubName);
}

function nonEmpty(p: string): Promise<boolean> {
  return new Promise((resolve) => fs.stat(p, (err: any, st: any) => resolve(!err && st.size > 0)));
}

interface Have { thumbnail: boolean; storyboard: boolean; clips: boolean; fingerprint: boolean; }

async function whatExists(hash: string, profile?: string): Promise<Have> {
  const base = outputFolder();
  const [t, f, c, ct, fp] = await Promise.all([
    nonEmpty(path.join(base, 'thumbnails', hash + '.jpg')),
    nonEmpty(path.join(base, 'filmstrips', hash + '.jpg')),
    nonEmpty(path.join(base, 'clips', hash + '.mp4')),
    nonEmpty(path.join(base, 'clips', hash + '.jpg')),
    nonEmpty(fingerprintPath(hash, profile)),
  ]);
  return { thumbnail: t, storyboard: f, clips: c && ct, fingerprint: fp };
}

/** the kinds a folder wants according to its own aspects */
function kindsOf(inputSource: number): ExtractKinds {
  const { aspects, settings } = resolveFolder(GLOBALS.selectedSourceFolders[inputSource], GLOBALS.screenshotSettings);
  return { thumbnail: aspects.thumbnail, storyboard: aspects.storyboard, clips: aspects.clips && settings.clipSnippets > 0 };
}

/** one reachability check per source folder (not per file), never blocking */
async function sourceOnline(inputSource: number, cache: Map<number, boolean>): Promise<boolean> {
  if (cache.has(inputSource)) { return cache.get(inputSource); }
  const src = GLOBALS.selectedSourceFolders[inputSource];
  const ok = !!src && await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 5000);
    fs.access(src.path, (err: any) => { clearTimeout(timer); resolve(!err); });
  });
  cache.set(inputSource, ok);
  return ok;
}

// ---------------------------------------------------------------------------------------------------------------------
//   Scans
// ---------------------------------------------------------------------------------------------------------------------

/** hub wide: what is missing, counting only what each folder wants */
export async function scanThumbs(items: ThumbJobItem[]): Promise<void> {
  const seen = new Set<string>();
  const scan: ThumbScan = {
    total: 0, missingThumb: 0, missingFilmstrip: 0, missingClip: 0, needWork: 0, needWorkOffline: 0
  };
  const onlineCache = new Map<number, boolean>();

  for (const it of items) {
    if (seen.has(it.hash)) { continue; }
    seen.add(it.hash);
    scan.total++;
    const want = kindsOf(it.inputSource);
    const have = await whatExists(it.hash, it.profile);
    const mT = want.thumbnail && !have.thumbnail, mF = want.storyboard && !have.storyboard, mC = want.clips && !have.clips;
    if (mT) { scan.missingThumb++; }
    if (mF) { scan.missingFilmstrip++; }
    if (mC) { scan.missingClip++; }
    if (mT || mF || mC) {
      scan.needWork++;
      if (!(await sourceOnline(it.inputSource, onlineCache))) { scan.needWorkOffline++; }
    }
  }
  send('thumbs-scan-result', scan);
}


/** one folder: how many of its videos already have each kind of data (whether the folder wants it or not) */
export async function scanFolder(inputSource: number, items: ThumbJobItem[]): Promise<void> {
  const seen = new Set<string>();
  const out: FolderScan = {
    inputSource, total: 0, online: await sourceOnline(inputSource, new Map()),
    have: { thumbnail: 0, storyboard: 0, clips: 0, fingerprint: 0 },
  };

  for (const it of items) {
    if (it.inputSource !== inputSource || seen.has(it.hash)) { continue; }
    seen.add(it.hash);
    out.total++;
    const h = await whatExists(it.hash, it.profile);
    if (h.thumbnail) { out.have.thumbnail++; }
    if (h.storyboard) { out.have.storyboard++; }
    if (h.clips) { out.have.clips++; }
    if (h.fingerprint) { out.have.fingerprint++; }
  }
  send('folder-scan-result', out);
}

// ---------------------------------------------------------------------------------------------------------------------
//   The job
// ---------------------------------------------------------------------------------------------------------------------

export function cancelThumbRepair(): void {
  cancelled = true;
  paused = false;
  if (queue) { queue.kill(); }
  send('thumbs-finished', { cancelled: true, failures: [] as ThumbFailure[], created: 0 });
}

/** pause / resume the repair job (the file being written right now is finished first) */
export function pauseThumbRepair(): void {
  paused = true;
  if (queue) { queue.pause(); }
  send('thumbs-progress', { ...lastProg, paused: true });
}

export function resumeThumbRepair(): void {
  paused = false;
  if (queue) { queue.resume(); }
  send('thumbs-progress', { ...lastProg, paused: false });
}

export async function repairThumbs(items: ThumbJobItem[], workers: number, opts?: RepairOptions): Promise<void> {

  cancelled = false;
  paused = false;
  if (queue) { queue.kill(); }

  const options: RepairOptions = opts || {};
  const overwrite: ExtractKinds = { ...(options.overwrite || noKinds()) };

  // elements sharing a hash share the files -> do the work once, tell every element about the result
  const idxByHash = new Map<string, number[]>();
  const todo: { item: ThumbJobItem, kinds: ExtractKinds, over: ExtractKinds }[] = [];

  for (const it of items) {
    if (options.onlyInputSource !== undefined && it.inputSource !== options.onlyInputSource) { continue; }
    const list = idxByHash.get(it.hash);
    if (list) { list.push(it.idx); continue; }
    idxByHash.set(it.hash, [it.idx]);

    const kinds: ExtractKinds = options.kinds ? { ...options.kinds } : kindsOf(it.inputSource);
    const have = await whatExists(it.hash, it.profile);
    const needs = (kinds.thumbnail && (!have.thumbnail || overwrite.thumbnail)) ||
                  (kinds.storyboard && (!have.storyboard || overwrite.storyboard)) ||
                  (kinds.clips && (!have.clips || overwrite.clips));
    if (needs) { todo.push({ item: it, kinds, over: overwrite }); }
  }

  const prog: ThumbProgress = { done: 0, total: todo.length, created: 0, offline: 0, failed: 0, current: '' };
  const failures: ThumbFailure[] = [];
  const screensUpdates: { idx: number, screens: number }[] = [];
  let last = 0;
  const report = (force?: boolean) => {
    const now = Date.now();
    if (!force && now - last < 250) { return; }
    last = now;
    lastProg = { ...prog, paused };
    send('thumbs-progress', lastProg);
  };
  const flushScreens = () => {
    if (screensUpdates.length) { send('folder-screens', screensUpdates.splice(0, screensUpdates.length)); }
  };

  report(true);
  if (todo.length === 0) {
    send('thumbs-finished', { cancelled: false, failures, created: 0 });
    return;
  }

  queue = async.queue((job: { item: ThumbJobItem, kinds: ExtractKinds, over: ExtractKinds }, cb: () => void) => {
    if (cancelled) { cb(); return; }
    const item = job.item;
    prog.current = item.fileName;
    report();

    const src = GLOBALS.selectedSourceFolders[item.inputSource];
    if (!src) { prog.offline++; prog.done++; cb(); return; }

    // this folder's own settings; if clips are asked for explicitly they must be buildable
    const { settings } = resolveFolder(src, GLOBALS.screenshotSettings, job.kinds.clips);

    // a (re)built storyboard gets the number of screenshots of the NEW settings; the hover preview needs it
    const screens = screensFor(settings, item.duration);
    const element = {
      hash: item.hash, partialPath: item.partialPath, fileName: item.fileName,
      duration: item.duration, screens: job.kinds.storyboard ? screens : item.screens, height: item.height,
      inputSource: item.inputSource,
    } as ImageElement;

    extractAllWithResult(element, src.path, outputFolder(), settings, job.kinds, job.over)
      .then((r) => {
        if (r.ok) { prog.created++; }
        else if (r.reason && r.reason.startsWith('video file not found')) { prog.offline++; }
        else { prog.failed++; failures.push({ idx: item.idx, fileName: item.fileName, reason: r.reason || 'unknown' }); }

        if (r.rewrote.storyboard) {
          (idxByHash.get(item.hash) || [item.idx]).forEach((idx: number) => screensUpdates.push({ idx, screens }));
          if (screensUpdates.length >= 50) { flushScreens(); }
        }
      })
      .catch((e) => {
        prog.failed++; failures.push({ idx: item.idx, fileName: item.fileName, reason: String(e) });
      })
      .then(() => { prog.done++; report(); cb(); });
  }, Math.max(1, Math.min(4, workers || 1)));

  queue.drain(() => {
    if (cancelled) { return; }
    flushScreens();
    report(true);
    send('thumbs-finished', { cancelled: false, failures, created: prog.created });
  });

  todo.forEach((j) => queue.push(j));
}
