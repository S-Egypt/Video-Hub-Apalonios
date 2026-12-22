/**
 * "Files indexed more than once"
 *
 * The same physical file can end up in the hub several times -- e.g. when the same folder / drive was added twice,
 * when two source folders overlap, or when a folder was moved and re-added. Every extra entry means the thumbnails,
 * storyboards, clips and fingerprints of that video were extracted again (or read again), while all of them share the
 * same files on disk because those are keyed by the file hash.
 *
 * This scan takes the live hub entries, groups them by the full path of the video on disk and reports every group
 * with more than one entry. Nothing is modified: the Angular side decides which entries to remove (it simply marks the
 * extras as deleted and saves the hub -- the video file itself is never touched).
 */

import * as path from 'path';
const fs = require('fs');

import { GLOBALS } from './main-globals';
import type { MultiIndexGroup, MultiIndexReport } from '../interfaces/duplicates.interface';

export interface MultiIndexItem {
  idx: number;
  inputSource: number;
  partialPath: string;
  fileName: string;
  hash: string;
  fileSize: number;
}

function norm(p: string): string {
  const n = path.normalize(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

function nonEmpty(p: string): Promise<boolean> {
  return new Promise((resolve) => fs.stat(p, (err: any, st: any) => resolve(!err && st.size > 0)));
}

export async function findMultiIndexed(items: MultiIndexItem[]): Promise<void> {
  const base = path.join(GLOBALS.selectedOutputFolder, 'vha-' + GLOBALS.hubName);
  const byPath = new Map<string, MultiIndexItem[]>();

  items.forEach((it) => {
    const src = GLOBALS.selectedSourceFolders[it.inputSource];
    const full = norm(src ? path.join(src.path, it.partialPath, it.fileName) : path.join(it.partialPath, it.fileName));
    const arr = byPath.get(full);
    if (arr) { arr.push(it); } else { byPath.set(full, [it]); }
  });

  const groups: MultiIndexGroup[] = [];
  let extraEntries = 0;
  const wasted = { thumbnail: 0, storyboard: 0, clips: 0, fingerprint: 0 };

  const checks: Promise<void>[] = [];
  byPath.forEach((members: MultiIndexItem[], full: string) => {
    if (members.length < 2) { return; }

    // what the shared extracted data of this video looks like (keyed by hash => identical for all entries)
    const hash = members[0].hash;
    checks.push(Promise.all([
      nonEmpty(path.join(base, 'thumbnails', hash + '.jpg')),
      nonEmpty(path.join(base, 'filmstrips', hash + '.jpg')),
      nonEmpty(path.join(base, 'clips', hash + '.mp4')),
      nonEmpty(path.join(base, 'clips', hash + '.jpg')),
      nonEmpty(path.join(base, 'fingerprints', hash + '.fp')),
    ]).then(([t, f, c, ct, fp]) => {
      const extra = members.length - 1;
      extraEntries += extra;
      wasted.thumbnail += t ? extra : 0;
      wasted.storyboard += f ? extra : 0;
      wasted.clips += (c && ct) ? extra : 0;
      wasted.fingerprint += fp ? extra : 0;
      groups.push({
        path: full,
        count: members.length,
        bytes: members[0].fileSize || 0,
        members: members.map((m) => ({ idx: m.idx, inputSource: m.inputSource, fileName: m.fileName })),
        have: {
          thumbnail: t ? members.length : 0, storyboard: f ? members.length : 0,
          clips: (c && ct) ? members.length : 0, fingerprint: fp ? members.length : 0,
        },
      });
    }));
  });

  await Promise.all(checks);

  groups.sort((a, b) => b.count - a.count || b.bytes - a.bytes);

  const report: MultiIndexReport = { groups, total: items.length, extraEntries, wasted };
  try { GLOBALS.angularApp.sender.send('multi-index-result', report); } catch (e) { /* window gone */ }
}
