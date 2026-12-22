/**
 * Extra media details for the table view: audio bitrate, codecs, channels.
 *  - `mediaFieldsFromProbe` is used by the import (one ffprobe call, parsed once)
 *  - `refreshMediaInfo` back-fills existing hub entries (needs the drive connected)
 */

import * as path from 'path';
const fs = require('fs');
const execFile = require('child_process').execFile;
const async = require('async');

const ffprobePath: string = require('@ffprobe-installer/ffprobe').path.replace('app.asar', 'app.asar.unpacked');

import { GLOBALS } from './main-globals';
import type { FpJobItem, MediaInfoFields, MediaInfoResult, MediaInfoProgress } from '../interfaces/duplicates.interface';

function bps(v: any): number {
  const n = parseInt(v, 10);
  return isFinite(n) && n > 0 ? n : 0;
}

/**
 * @param probe  parsed `ffprobe -show_streams -show_format` JSON (all streams, not only video)
 */
export function mediaFieldsFromProbe(probe: any): MediaInfoFields {
  const streams: any[] = (probe && probe.streams) || [];
  const video = streams.find((s: any) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic)) ||
                streams.find((s: any) => s.codec_type === 'video');
  const audio = streams.find((s: any) => s.codec_type === 'audio');
  const format = (probe && probe.format) || {};

  // MKV / WebM often carry the stream bitrate only as a tag
  const tagBps = (s: any) => (s && s.tags ? bps(s.tags.BPS || s.tags['BPS-eng']) : 0);

  let audioBps = audio ? (bps(audio.bit_rate) || tagBps(audio)) : 0;
  let videoBps = video ? (bps(video.bit_rate) || tagBps(video)) : 0;
  const totalBps = bps(format.bit_rate);

  // estimate what ffprobe does not tell us
  if (!videoBps && totalBps) { videoBps = Math.max(0, totalBps - audioBps); }
  if (audio && !audioBps && totalBps && videoBps && totalBps > videoBps) { audioBps = totalBps - videoBps; }

  return {
    audioBitrate: Math.round(audioBps / 1000),
    videoBitrate: Math.round(videoBps / 1000),
    audioCodec: audio ? String(audio.codec_name || '') : '',
    videoCodec: video ? String(video.codec_name || '') : '',
    audioChannels: audio ? (parseInt(audio.channels, 10) || 0) : 0,
  };
}

function probe(fullPath: string): Promise<any | null> {
  return new Promise((resolve) => {
    execFile(
      ffprobePath,
      ['-v', 'error', '-of', 'json', '-show_streams', '-show_format', path.normalize(fullPath)],
      { maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 120000 },
      (err: any, out: string) => {
        if (err && !out) { resolve(null); return; }
        try { resolve(JSON.parse(out)); } catch (e) { resolve(null); }
      }
    );
  });
}

// ---------------------------------------------------------------------------------------------------------------------

let queue: any = null;
let cancelled = false;
let paused = false;

function send(channel: string, ...args: any[]): void {
  try { GLOBALS.angularApp.sender.send(channel, ...args); } catch (e) { /* window gone */ }
}

export function cancelMediaInfo(): void {
  cancelled = true;
  paused = false;
  if (queue) { queue.kill(); }
  send('mediainfo-finished', { cancelled: true });
}

export function pauseMediaInfo(): void {
  paused = true;
  if (queue) { queue.pause(); }
}

export function resumeMediaInfo(): void {
  paused = false;
  if (queue) { queue.resume(); }
}

export function refreshMediaInfo(items: FpJobItem[], workers: number = 2): void {
  cancelled = false;
  paused = false;
  if (queue) { queue.kill(); }

  const prog: MediaInfoProgress = { done: 0, total: items.length, offline: 0, failed: 0, current: '' };
  let batch: MediaInfoResult[] = [];
  let lastSent = 0;

  const flush = (force?: boolean) => {
    if (batch.length && (force || batch.length >= 25)) { send('mediainfo-batch', batch); batch = []; }
    const now = Date.now();
    if (force || now - lastSent > 250) { lastSent = now; send('mediainfo-progress', { ...prog, paused }); }
  };

  queue = async.queue((item: FpJobItem, cb: () => void) => {
    if (cancelled) { cb(); return; }
    const src = GLOBALS.selectedSourceFolders[item.inputSource];
    const full = src ? path.join(src.path, item.partialPath, item.fileName) : '';

    prog.current = item.fileName;
    flush();

    const reachable = full ? fs.promises.access(full).then(() => true, () => false) : Promise.resolve(false);

    reachable.then((ok: boolean) => {
      if (!ok) { prog.offline++; return null; }
      return probe(full).then((p: any) => {
        if (!p) { prog.failed++; }
        else { batch.push({ idx: item.idx, ...mediaFieldsFromProbe(p) }); }
      });
    }).catch(() => { prog.failed++; })
      .then(() => { prog.done++; flush(); cb(); });
  }, Math.max(1, Math.min(4, workers)));

  queue.drain(() => {
    if (cancelled) { return; }
    flush(true);
    send('mediainfo-finished', { cancelled: false });
  });

  if (!items.length) { send('mediainfo-finished', { cancelled: false }); return; }
  items.forEach((it: FpJobItem) => queue.push(it));
}
