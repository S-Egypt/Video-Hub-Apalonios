import { Injectable, NgZone, signal } from '@angular/core';

import { SourceFolderService } from '../components/statistics/source-folder.service';

export type TaskState = 'running' | 'done' | 'stopped' | 'problem';

export interface Task {
  key: string;
  title: string;
  state: TaskState;
  done: number;
  total: number;
  indeterminate: boolean;
  current: string;
  startedAt: number;
  finishedAt: number;
  counters: { label: string, value: number }[];
  stop?: string;               // name of the thing that stops this task (handled by the screen)
  note?: string;
  paused?: boolean;            // the job is paused (it finishes the file it is working on)
  pausable?: string;           // name of the IPC channel pair used to pause / resume this task
}

export interface HistoryEntry { title: string; summary: string; startedAt: number; finishedAt: number; state: TaskState; }
export interface FeedEntry { at: number; text: string; kind: 'info' | 'ok' | 'warn'; }
export interface ScanWarning { inputSource: number; known: number; found: number; at: number; }

/**
 * Collects everything that is going on in the background (scans, imports, picture / clip jobs, fingerprints, duplicate
 * search, new-file checks, drive monitor) in one place for the "Progress" tab.
 */
@Injectable({ providedIn: 'root' })
export class ActivityService {

  tasks = signal<Record<string, Task>>({});
  history = signal<HistoryEntry[]>([]);
  feed = signal<FeedEntry[]>([]);
  warnings = signal<ScanWarning[]>([]);
  now = signal(Date.now());

  private pendingImported: Record<number, number> = {};

  constructor(private sourceFolderService: SourceFolderService, private zone: NgZone) {
    const on = (channel: string, fn: (...a: any[]) => void) =>
      (window as any).myElectron.receiveFromMain(channel, (...args: any[]) => this.zone.run(() => fn(...args)));

    // ---- scans & imports
    on('started-watching-this-dir', (idx: number) => {
      const f = this.sourceFolderService.selectedSourceFolder[idx];
      this.begin('scan:' + idx, 'Scanning ' + (f ? f.path : 'folder ' + idx), { indeterminate: true, counters: [{ label: 'new videos found', value: 0 }] });
      this.log('Scanning ' + (f ? f.path : 'folder ' + idx), 'info');
    });
    on('new-video-meta', (e: { inputSource: number }) => {
      this.pendingImported[e.inputSource] = (this.pendingImported[e.inputSource] || 0) + 1;
    });
    on('all-files-found-in-dir', (idx: number, found: Map<string, 1>) => {
      this.flushImported();
      const n = found && (found as any).size !== undefined ? (found as any).size : 0;
      this.finish('scan:' + idx, 'done', n ? `${n} video files in the folder` : 'finished');
    });
    on('scan-aborted', (idx: number, reason: string) => {
      this.flushImported();
      const why = reason === 'suspicious' ? 'result held back (suspiciously incomplete) – nothing was removed'
        : reason === 'gone' ? 'the drive went away while it was read – nothing was removed'
        : 'the drive did not answer – nothing was removed';
      this.finish('scan:' + idx, 'problem', why);
      this.log('Scan of folder ' + idx + ': ' + why, 'warn');
    });
    on('scan-suspicious', (w: { inputSource: number, known: number, found: number }) => {
      this.warnings.update(list => [...list.filter(x => x.inputSource !== w.inputSource), { ...w, at: Date.now() }]);
    });

    on('import-progress-update', (current: number, total: number, stage: string, fileName?: string) => {
      if (stage === 'importingMeta') {
        this.progress('import-meta', 'Import: reading video details', current, total, fileName || '', { stop: 'import', pausable: 'import' });
      } else if (stage === 'importingScreenshots') {
        this.finish('import-meta', 'done', `${total} videos read`);
        this.progress('import-thumbs', 'Import: creating thumbnails and storyboards', current, total, fileName || '', { stop: 'import', pausable: 'import' });
      } else if (stage === 'done') {
        this.finish('import-meta', 'done', 'finished');
        this.finish('import-thumbs', 'done', 'finished');
      }
    });

    // ---- pictures / clips
    on('thumbs-progress', (p: { done: number, total: number, created: number, offline: number, failed: number, current: string, paused?: boolean }) => {
      this.progress('thumbs', 'Creating thumbnails, storyboards and clips', p.done, p.total, p.current, {
        stop: 'thumbs', pausable: 'thumbs', paused: p.paused,
        counters: [{ label: 'completed', value: p.created }, { label: 'failed', value: p.failed }, { label: 'offline', value: p.offline }],
      });
    });
    on('thumbs-finished', (r: { cancelled: boolean, created: number, failures: any[] }) => {
      this.finish('thumbs', r.cancelled ? 'stopped' : (r.failures && r.failures.length ? 'problem' : 'done'),
        r.cancelled ? 'stopped' : `${r.created} completed` + (r.failures && r.failures.length ? `, ${r.failures.length} could not be read` : ''));
    });

    // ---- fingerprints
    on('fp-progress', (p: { done: number, total: number, skippedOffline: number, failed: number, current: string, paused?: boolean }) => {
      this.progress('fingerprints', 'Indexing duplicate fingerprints', p.done, p.total, p.current, {
        stop: 'fingerprints', pausable: 'fingerprints', paused: p.paused,
        counters: [{ label: 'skipped (offline)', value: p.skippedOffline }, { label: 'failed', value: p.failed }],
      });
    });
    on('fp-finished', (r: { cancelled: boolean }) => { this.finish('fingerprints', r && r.cancelled ? 'stopped' : 'done', r && r.cancelled ? 'stopped' : 'finished'); });

    // ---- media info
    on('mediainfo-progress', (p: { done: number, total: number, offline: number, failed: number, current?: string, paused?: boolean }) => {
      this.progress('mediainfo', 'Reading media info (audio, codecs)', p.done, p.total, p.current || '', {
        stop: 'mediainfo', pausable: 'mediainfo', paused: p.paused,
        counters: [{ label: 'offline', value: p.offline }, { label: 'unreadable', value: p.failed }],
      });
    });
    on('mediainfo-finished', (r: { cancelled: boolean }) => { this.finish('mediainfo', r && r.cancelled ? 'stopped' : 'done', r && r.cancelled ? 'stopped' : 'finished'); });

    // ---- duplicate search
    on('dup-progress', (p: { stage: string, done: number, total: number, paused?: boolean }) => {
      if (p.stage === 'done') { return; }
      const label = p.stage === 'loading' ? 'reading fingerprints' : p.stage === 'indexing' ? 'building the index' : 'comparing videos';
      this.progress('dupsearch', 'Duplicate search: ' + label, p.done, p.total, '', { stop: 'dupsearch', pausable: 'dupsearch', paused: p.paused });
    });
    on('dup-paused', (paused: boolean) => { this.markPaused('dupsearch', paused); });
    on('dup-results', (r: { groups: any[], seconds: number }) => { this.finish('dupsearch', 'done', `${r.groups.length} groups found in ${Math.round(r.seconds)} s`); });
    on('dup-cancelled', () => { this.finish('dupsearch', 'stopped', 'cancelled'); });
    on('dup-error', (m: string) => { this.finish('dupsearch', 'problem', String(m)); });

    // ---- checking new files
    on('check-progress', (p: { done: number, total: number, current: string, stage: string, paused?: boolean }) => {
      const label = p.stage === 'preparing' ? 'loading the library' : p.stage === 'reading' ? 'reading file' : p.stage === 'fingerprinting' ? 'sampling frames' : 'comparing';
      this.progress('check', 'Checking new files: ' + label, p.done, p.total, p.current, { stop: 'check', pausable: 'check', paused: p.paused });
    });
    on('check-paused', (paused: boolean) => { this.markPaused('check', paused); });
    on('check-finished', (r: { cancelled: boolean }) => { this.finish('check', r && r.cancelled ? 'stopped' : 'done', r && r.cancelled ? 'stopped' : 'finished'); });
    on('check-error', (m: string) => { this.finish('check', 'problem', String(m)); });

    // ---- moving files
    on('files-move-finished', (r: { ok: number, failed: number }) => { this.log(`Moved ${r.ok} file(s)` + (r.failed ? `, ${r.failed} failed` : ''), r.failed ? 'warn' : 'ok'); });

    // ---- drives
    on('drive-sync-event', (e: { inputSource: number, added: number, removed: number }) => {
      const f = this.sourceFolderService.selectedSourceFolder[e.inputSource];
      this.log(`${f ? f.path : 'Folder ' + e.inputSource}: ` + (e.added ? `+${e.added} new ` : '') + (e.removed ? `−${e.removed} removed` : ''), 'info');
    });
    on('directory-now-connected', (idx: number) => {
      const f = this.sourceFolderService.selectedSourceFolder[idx];
      this.log((f ? f.path : 'Folder ' + idx) + ' is connected', 'ok');
    });
    on('directory-now-disconnected', (idx: number) => {
      const f = this.sourceFolderService.selectedSourceFolder[idx];
      this.log((f ? f.path : 'Folder ' + idx) + ' is offline – its videos stay in the hub', 'warn');
    });

    // a calm once-a-second clock, only while something runs, outside Angular's change detection
    this.zone.runOutsideAngular(() => setInterval(() => {
      const running = this.runningCount() > 0;
      const hasPending = Object.keys(this.pendingImported).length > 0;
      if (running || hasPending) { this.zone.run(() => { this.flushImported(); this.now.set(Date.now()); }); }
    }, 1000));
  }

  // ---------------------------------------------------------------------------------------------------------------------

  runningCount(): number { return Object.values(this.tasks()).filter(t => t.state === 'running').length; }

  running(): Task[] { return Object.values(this.tasks()).filter(t => t.state === 'running').sort((a, b) => a.startedAt - b.startedAt); }

  dismissWarning(idx: number): void { this.warnings.update(list => list.filter(w => w.inputSource !== idx)); }

  /** remember / clear the paused state of a task (set from the progress events of the node side) */
  markPaused(key: string, paused: boolean): void {
    this.tasks.update(all => {
      const t = all[key];
      return t ? { ...all, [key]: { ...t, paused } } : all;
    });
  }

  /** pause a running job (the IPC channel pair is stored on the task) */
  pause(key: string): void {
    const t = this.tasks()[key];
    if (!t || !t.pausable) { return; }
    (window as any).myElectron.sendToMain(t.pausable + '-pause');
    this.markPaused(key, true);
  }

  resume(key: string): void {
    const t = this.tasks()[key];
    if (!t || !t.pausable) { return; }
    (window as any).myElectron.sendToMain(t.pausable + '-resume');
    this.markPaused(key, false);
  }

  private log(text: string, kind: FeedEntry['kind']): void {
    this.feed.update(list => [{ at: Date.now(), text, kind }, ...list].slice(0, 80));
  }

  private flushImported(): void {
    const idxs = Object.keys(this.pendingImported);
    if (!idxs.length) { return; }
    const add = this.pendingImported;
    this.pendingImported = {};
    this.tasks.update(t => {
      const next = { ...t };
      idxs.forEach(k => {
        const task = next['scan:' + k];
        if (task) { next['scan:' + k] = { ...task, counters: [{ label: 'new videos found', value: (task.counters[0] ? task.counters[0].value : 0) + add[+k] }] }; }
      });
      return next;
    });
  }

  private begin(key: string, title: string, extra: Partial<Task>): void {
    this.tasks.update(t => ({
      ...t,
      [key]: {
        key, title, state: 'running', done: 0, total: 0, indeterminate: false, current: '', startedAt: Date.now(), finishedAt: 0,
        counters: [], ...extra,
      } as Task,
    }));
  }

  private progress(key: string, title: string, done: number, total: number, current: string, extra: Partial<Task>): void {
    const existing = this.tasks()[key];
    if (!existing || existing.state !== 'running') { this.begin(key, title, {}); }
    // keep the paused state that was reported by the node side when the event does not carry it
    const keepPaused = this.tasks()[key] ? this.tasks()[key].paused : undefined;
    this.tasks.update(t => ({ ...t, [key]: { ...t[key], title, done, total, current, indeterminate: !(total > 0), paused: keepPaused, ...extra } }));
  }

  private finish(key: string, state: TaskState, summary: string): void {
    const t = this.tasks()[key];
    if (!t || t.state !== 'running') { return; }
    const finishedAt = Date.now();
    this.tasks.update(all => ({ ...all, [key]: { ...t, state, finishedAt, done: state === 'done' && t.total ? t.total : t.done } }));
    this.history.update(list => [{ title: t.title, summary, startedAt: t.startedAt, finishedAt, state }, ...list].slice(0, 40));
  }
}
