/**
 * File operations used by bulk actions and the compare view:
 *  - move files to another folder (also across drives)
 *  - grab a single frame of two videos for side-by-side comparison
 *  - open several files in the preferred player
 *  - list drives
 */

import * as path from 'path';
import { shell } from 'electron';
const fs = require('fs');
const spawn = require('child_process').spawn;
const os = require('os');

const ffmpegPath: string = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');

import { GLOBALS } from './main-globals';
import { noteFileMoved, noteFileMoveFailed } from './main-extract-async';
import type {
  MoveJob, MoveResult, CopyJob, CopyOptions, CompareFramesRequest, DriveInfo
} from '../interfaces/duplicates.interface';

function send(channel: string, ...args: any[]): void {
  try { GLOBALS.angularApp.sender.send(channel, ...args); } catch (e) { /* window gone */ }
}

// ---------------------------------------------------------------------------------------------------------------------
//   Move / copy files
// ---------------------------------------------------------------------------------------------------------------------

const exists = (p: string): Promise<boolean> => fs.promises.access(p).then(() => true, () => false);

/** "name - Copy.ext", "name - Copy (2).ext", ... -- the Windows way of keeping both files */
async function copyNamedTarget(dir: string, fileName: string): Promise<string> {
  const parsed = path.parse(fileName);
  let candidate = path.join(dir, `${parsed.name} - Copy${parsed.ext}`);
  let n = 2;
  while (await exists(candidate)) {
    candidate = path.join(dir, `${parsed.name} - Copy (${n})${parsed.ext}`);
    n++;
  }
  return candidate;
}

/** "name (1).ext", "name (2).ext", ... */
async function numberedTarget(dir: string, fileName: string): Promise<string> {
  const parsed = path.parse(fileName);
  let candidate = path.join(dir, fileName);
  let n = 1;
  while (await exists(candidate)) {
    candidate = path.join(dir, `${parsed.name} (${n})${parsed.ext}`);
    n++;
  }
  return candidate;
}

/** the path a file gets in the destination, following the chosen policy */
async function targetFor(dir: string, fileName: string, policy: CopyOptions['policy']): Promise<string> {
  const direct = path.join(dir, fileName);
  if (policy === 'overwrite' || !(await exists(direct))) { return direct; }
  return policy === 'numbered' ? numberedTarget(dir, fileName) : copyNamedTarget(dir, fileName);
}

/** create a shortcut / link to the file instead of copying it */
async function createShortcut(from: string, dir: string, fileName: string, policy: CopyOptions['policy']): Promise<string> {
  if (process.platform === 'win32') {
    const base = path.parse(fileName).name;
    let candidate = path.join(dir, base + '.lnk');
    let n = 1;
    while (await exists(candidate)) {
      candidate = path.join(dir, `${base} (${n}).lnk`);
      n++;
    }
    // the target path is absolute; the shortcut works no matter where the folder is opened from
    shell.writeShortcutLink(candidate, { target: path.normalize(from) });
    return candidate;
  }
  // macOS / Linux: a symbolic link plays the role of the .lnk
  const target = await targetFor(dir, fileName, policy);
  await fs.promises.symlink(path.normalize(from), target, 'file');
  return target;
}

async function copyOne(from: string, destDir: string, options: CopyOptions): Promise<string> {
  const fileName = path.basename(from);
  if (options.shortcuts) { return createShortcut(from, destDir, fileName, options.policy); }
  const to = await targetFor(destDir, fileName, options.policy);
  await fs.promises.copyFile(from, to);
  return to;
}

async function moveOne(from: string, destDir: string, options?: CopyOptions): Promise<string> {
  const policy: CopyOptions['policy'] = options ? options.policy : 'rename';
  const fileName = path.basename(from);

  if (options && options.shortcuts) {
    // "create a shortcut instead of moving": the video stays where it is, only the link goes to the destination
    return createShortcut(from, destDir, fileName, policy);
  }

  const to = await targetFor(destDir, fileName, policy);
  noteFileMoved(from, to);                       // before the file system events of the move arrive
  try {
    try {
      await fs.promises.rename(from, to);
    } catch (e) {
      // different drive: copy, verify, then remove the original
      await fs.promises.copyFile(from, to);
      const [a, b] = await Promise.all([fs.promises.stat(from), fs.promises.stat(to)]);
      if (a.size !== b.size) {
        await fs.promises.unlink(to).catch(() => { /* ignore */ });
        throw new Error('copy verification failed');
      }
      await fs.promises.unlink(from);
    }
    return to;
  } catch (e) {
    noteFileMoveFailed(from, to);
    throw e;
  }
}

export async function moveFiles(jobs: MoveJob[], destDir: string, options?: CopyOptions): Promise<void> {
  let ok = 0, failed = 0;
  try { await fs.promises.mkdir(destDir, { recursive: true }); } catch (e) { /* reported per file below */ }

  for (const job of jobs) {
    const res: MoveResult = { idx: job.idx, ok: false, to: '' };
    try {
      if (path.dirname(path.normalize(job.from)) === path.normalize(destDir)) {
        throw new Error('already in this folder');
      }
      res.to = await moveOne(job.from, destDir, options);
      res.ok = true; ok++;
      if (options && options.shortcuts) { res.shortcut = true; }
    } catch (e) {
      res.error = String((e as any).message || e); failed++;
    }
    send('files-moved', res);
  }
  send('files-move-finished', { ok, failed });
}

/** copy files (never changes the library: a rescan finds the new files) */
export async function copyFiles(jobs: CopyJob[], destDir: string, options: CopyOptions): Promise<void> {
  let ok = 0, failed = 0;
  try { await fs.promises.mkdir(destDir, { recursive: true }); } catch (e) { /* reported per file below */ }

  for (const job of jobs) {
    const res: MoveResult = { idx: job.idx, ok: false, to: '' };
    try {
      res.to = await copyOne(job.from, destDir, options);
      res.ok = true; ok++;
    } catch (e) {
      res.error = String((e as any).message || e); failed++;
    }
    send('files-copied', res);
  }
  send('files-copy-finished', { ok, failed });
}

// ---------------------------------------------------------------------------------------------------------------------
//   Single frame for comparison
// ---------------------------------------------------------------------------------------------------------------------

function grabFrame(file: string, t: number, height: number): Promise<string | null> {
  return new Promise((resolve) => {
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-ss', Math.max(0, t).toFixed(2), '-i', file,
      '-frames:v', '1', '-vf', `scale=-2:${Math.max(90, Math.min(1080, height))}`,
      '-q:v', '3', '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1',
    ];
    let child;
    try { child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch (e) { resolve(null); return; }

    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => { try { child.kill(); } catch (e) { /* ignore */ } }, 30000);
    child.stdout.on('data', (d: Buffer) => { size += d.length; if (size < 6e6) { chunks.push(d); } });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', (code: number) => {
      clearTimeout(timer);
      resolve(code === 0 && size > 0 ? 'data:image/jpeg;base64,' + Buffer.concat(chunks).toString('base64') : null);
    });
  });
}

export async function compareFrames(req: CompareFramesRequest): Promise<void> {
  const items = (req.items || []).slice(0, 4);
  const frames = await Promise.all(items.map((it) => grabFrame(it.path, it.t, req.height)));
  send('compare-frames-result', { id: req.id, frames });
}

// ---------------------------------------------------------------------------------------------------------------------
//   Drives
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Never uses synchronous calls: unreachable network drives, sleeping disks and empty card readers can block Windows
 * for a long time, so every drive is probed in parallel with its own short timeout.
 */
export async function listDrivesAsync(): Promise<DriveInfo[]> {
  const candidates: string[] = [];

  if (process.platform === 'win32') {
    for (let c = 65; c <= 90; c++) { candidates.push(String.fromCharCode(c) + ':\\'); }
  } else {
    candidates.push('/');
    for (const base of ['/Volumes', '/media', '/mnt']) {
      try {
        const entries = await fs.promises.readdir(base, { withFileTypes: true });
        entries.forEach((e: any) => { if (e.isDirectory() || e.isSymbolicLink()) { candidates.push(path.join(base, e.name)); } });
      } catch (err) { /* base does not exist */ }
    }
  }

  const probe = (p: string): Promise<DriveInfo | null> => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 2500);
    fs.access(p, async (err: any) => {
      if (err) { clearTimeout(timer); resolve(null); return; }
      let total = 0, free = 0;
      try {
        const st = await fs.promises.statfs(p);
        total = st.blocks * st.bsize; free = st.bavail * st.bsize;
      } catch (e) { /* unknown size */ }
      clearTimeout(timer);
      if (process.platform === 'win32' && total === 0) { resolve(null); return; } // card reader without a card
      resolve({ path: p, label: p, total, free });
    });
  });

  return (await Promise.all(candidates.map(probe))).filter((d: DriveInfo | null) => !!d) as DriveInfo[];
}

// ---------------------------------------------------------------------------------------------------------------------
//   Open several files
// ---------------------------------------------------------------------------------------------------------------------

export function splitArgs(args: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m;
  while ((m = re.exec(args || '')) !== null) { out.push(m[1] !== undefined ? m[1] : m[2]); }
  return out;
}

export function openManyWithPlayer(execPath: string, files: string[], extraArgs: string): void {
  const child = spawn(path.normalize(execPath), [...splitArgs(extraArgs), ...files.map((f: string) => path.normalize(f))], {
    detached: true, stdio: 'ignore', windowsHide: false,
  });
  child.on('error', (e: any) => console.log('could not start player', e));
  child.unref();
}
