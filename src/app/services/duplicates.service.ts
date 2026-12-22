import { Injectable, NgZone, signal } from '@angular/core';

import { ImageElementService } from './image-element.service';
import { SourceFolderService } from '../components/statistics/source-folder.service';

import type { ImageElement } from '../../../interfaces/final-object.interface';
import type { SamplingSettings } from '../../../interfaces/folder-extract';
import type {
  CheckProgress, CheckResult, CheckSettings, DupGroup, DupProgress, DupSettings, DupSummary, FpJobItem, FpProgress,
  FpSettings, MediaInfoProgress, MediaInfoResult, MultiIndexGroup, MultiIndexReport, ThumbFailure, ThumbJobItem,
  ThumbProgress, ThumbScan
} from '../../../interfaces/duplicates.interface';

export interface DupOptions extends DupSettings, FpSettings {
  autoIndex: boolean;   // fingerprint new videos automatically after every scan
}

const STORAGE_KEY = 'vha-duplicates-options';

const DEFAULTS: DupOptions = {
  interval: 5,
  workers: 1,
  longSamples: 0,        // 0 = no cap on samples of long videos
  longMinutes: 40,
  autoIndex: false,
  exact: true,
  copies: true,
  sections: true,
  sensitivity: 'normal',
  minSectionSeconds: 30,
};

/**
 * Holds all state & IPC listeners for the offline-index / duplicate finder
 * (root service => state survives opening/closing the settings tab).
 */
@Injectable({ providedIn: 'root' })
export class DuplicatesService {

  options = signal<DupOptions>(this.loadOptions());

  // fingerprint indexing
  fpRunning = signal(false);
  fpProgress = signal<FpProgress>({ done: 0, total: 0, skippedOffline: 0, failed: 0, current: '' });
  fpIndexedCount = signal(0);
  /** the named fingerprint copies (each folder can use one of them with its own sampling parameters) */
  fpSets = signal<string[]>([]);

  // duplicate search
  dupRunning = signal(false);
  dupProgress = signal<DupProgress>({ stage: 'loading', done: 0, total: 0 });
  summary = signal<DupSummary | null>(null);
  error = signal('');

  // thumbnails & storyboards
  thumbScan = signal<ThumbScan | null>(null);
  thumbRunning = signal(false);
  thumbScanning = signal(false);
  thumbProgress = signal<ThumbProgress>({ done: 0, total: 0, created: 0, offline: 0, failed: 0, current: '' });
  thumbFailures = signal<ThumbFailure[]>([]);
  thumbFinished = signal(false);

  // media info (audio bitrate, codecs) back-fill
  mediaRunning = signal(false);
  mediaProgress = signal<MediaInfoProgress>({ done: 0, total: 0, offline: 0, failed: 0 });

  // checking NEW files against the library
  checkPaths = signal<string[]>([]);
  checkResults = signal<CheckResult[]>([]);
  checkRunning = signal(false);
  checkProgress = signal<CheckProgress>({ done: 0, total: 0, current: '', stage: 'preparing' });
  checkInfo = signal<{ indexed: number, libraryTotal: number } | null>(null);
  checkError = signal('');

  // files indexed more than once (the same file, several hub entries)
  multiIndexRunning = signal(false);
  multiIndexReport = signal<MultiIndexReport | null>(null);

  /** bumped whenever a file is deleted so views re-filter */
  deletedTick = signal(0);
  catalogMessage = signal('');

  constructor(
    private imageElementService: ImageElementService,
    private sourceFolderService: SourceFolderService,
    private zone: NgZone,
  ) {
    const on = (channel: string, fn: (...a: any[]) => void) =>
      (window as any).myElectron.receiveFromMain(channel, (...args: any[]) => this.zone.run(() => fn(...args)));

    on('fp-progress', (p: FpProgress) => { this.fpProgress.set(p); });
    on('fp-finished', () => { this.fpRunning.set(false); this.refreshStats(); });
    on('fp-stats', (n: number) => { this.fpIndexedCount.set(n); });
    on('fp-sets', (sets: string[]) => { this.fpSets.set(sets || []); });

    on('dup-progress', (p: DupProgress) => { this.dupProgress.set(p); });
    on('dup-results', (s: DupSummary) => { this.summary.set(s); this.dupRunning.set(false); });
    on('dup-cancelled', () => { this.dupRunning.set(false); });
    on('dup-error', (msg: string) => { this.error.set(msg); this.dupRunning.set(false); });

    on('thumbs-scan-result', (r: ThumbScan) => { this.thumbScan.set(r); this.thumbScanning.set(false); });
    on('thumbs-progress', (p: ThumbProgress) => { this.thumbProgress.set(p); });
    on('thumbs-finished', (r: { failures: ThumbFailure[], created: number, cancelled: boolean }) => {
      this.thumbFailures.set(r.failures || []);
      this.thumbRunning.set(false);
      this.thumbFinished.set(!r.cancelled);
      this.scanThumbs();
    });

    on('mediainfo-progress', (p: MediaInfoProgress) => { this.mediaProgress.set(p); });
    on('mediainfo-batch', (list: MediaInfoResult[]) => {
      list.forEach(r => {
        const e = this.imageElementService.imageElements[r.idx];
        if (!e) { return; }
        e.audioBitrate = r.audioBitrate; e.videoBitrate = r.videoBitrate;
        e.audioCodec = r.audioCodec; e.videoCodec = r.videoCodec; e.audioChannels = r.audioChannels;
        e.mediaInfoChecked = true;
      });
      this.imageElementService.finalArrayNeedsSaving = true;
    });
    on('mediainfo-finished', () => { this.mediaRunning.set(false); });

    on('check-paths', (paths: string[]) => {
      this.checkPaths.update(cur => Array.from(new Set([...cur, ...paths])));
    });
    on('check-progress', (p: CheckProgress) => { this.checkProgress.set(p); });
    on('check-result', (r: CheckResult) => { this.checkResults.update(cur => [...cur, r]); });
    on('check-finished', (i: { indexed: number, libraryTotal: number }) => {
      this.checkInfo.set({ indexed: i.indexed, libraryTotal: i.libraryTotal });
      this.checkRunning.set(false);
    });
    on('check-error', (msg: string) => { this.checkError.set(msg); this.checkRunning.set(false); });

    on('multi-index-result', (r: MultiIndexReport) => { this.multiIndexReport.set(r); this.multiIndexRunning.set(false); });

    on('file-deleted', () => { this.deletedTick.update(v => v + 1); });
    on('catalog-exported', (r: string) => { this.catalogMessage.set(r); });

    // optional: fingerprint automatically when a scan / import finishes
    on('import-progress-update', (_c: number, _t: number, stage: string) => {
      if (stage === 'done' && !this.fpRunning()) {
        setTimeout(() => { if (!this.fpRunning()) { this.startIndexing(undefined, true); } }, 1500);
      }
    });
  }

  // ------------------------------------------------------------------------------------------

  setOption<K extends keyof DupOptions>(key: K, value: DupOptions[K]): void {
    this.options.update(o => ({ ...o, [key]: value }));
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(this.options())); } catch (e) { /* ignore */ }
  }

  private loadOptions(): DupOptions {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      return { ...DEFAULTS, ...saved };
    } catch (e) {
      return { ...DEFAULTS };
    }
  }

  private liveElements(): ImageElement[] {
    return this.imageElementService.imageElements.filter(e => !e.deleted && e.duration > 0);
  }

  private toItem(e: ImageElement): FpJobItem {
    return {
      idx: e.index, hash: e.hash, inputSource: e.inputSource,
      partialPath: e.partialPath, fileName: e.fileName, duration: e.duration, fileSize: e.fileSize,
      profile: this.profileFor(e.inputSource),
    };
  }

  refreshStats(): void {
    const items = this.liveElements().map(e => ({ hash: e.hash, profile: this.profileFor(e.inputSource) }));
    (window as any).myElectron.sendToMain('fp-get-stats', items);
    (window as any).myElectron.sendToMain('fp-list-sets');
  }

  /** the fingerprint copy this folder stores its fingerprints in ('' = the main set) */
  profileFor(inputSource: number): string {
    const f = this.sourceFolderService.selectedSourceFolder[inputSource];
    return (f && f.extract && f.extract.fpVariant) || '';
  }

  /** the fingerprint sampling that applies to a folder: its own choice, otherwise the global one */
  samplingFor(inputSource: number): SamplingSettings {
    const f = this.sourceFolderService.selectedSourceFolder[inputSource];
    if (f && f.extract && f.extract.fingerprint && f.extract.sampling) { return f.extract.sampling; }
    const o = this.options();
    return { interval: o.interval, longSamples: o.longSamples || 0, longMinutes: o.longMinutes || 40 };
  }

  /**
   * Does this source folder take part in fingerprint indexing?
   *   - a folder with its own choices: only when "duplicate fingerprint" is ticked for it
   *   - a folder without choices (older hubs): when indexing by hand always; automatically only if the global
   *     "index new videos automatically" option is on
   */
  folderWantsFingerprint(idx: number, automatic: boolean): boolean {
    const f = this.sourceFolderService.selectedSourceFolder[idx];
    if (!f) { return false; }
    if (f.extract) { return !!f.extract.fingerprint; }
    return automatic ? this.options().autoIndex : true;
  }

  /**
   * @param inputSource  index just ONE source folder (whatever its choices say: "extract skipped aspects later")
   * @param automatic    called after an import: only folders that asked for automatic fingerprints
   */
  startIndexing(inputSource?: number, automatic: boolean = false): void {
    const o = this.options();
    const items = this.liveElements()
      .filter(e => inputSource !== undefined ? e.inputSource === inputSource : this.folderWantsFingerprint(e.inputSource, automatic))
      .map(e => ({ ...this.toItem(e), sampling: this.samplingFor(e.inputSource) }));
    if (!items.length) { return; }
    this.fpProgress.set({ done: 0, total: items.length, skippedOffline: 0, failed: 0, current: '' });
    this.fpRunning.set(true);
    (window as any).myElectron.sendToMain('fp-start', items, {
      interval: o.interval, workers: o.workers, longSamples: o.longSamples || 0, longMinutes: o.longMinutes || 40,
    } as FpSettings);
  }

  cancelIndexing(): void {
    (window as any).myElectron.sendToMain('fp-cancel');
    this.fpRunning.set(false);
  }

  pauseIndexing(): void { (window as any).myElectron.sendToMain('fp-pause'); }
  resumeIndexing(): void { (window as any).myElectron.sendToMain('fp-resume'); }

  startSearch(): void {
    const o = this.options();
    const items = this.liveElements().map(e => this.toItem(e));
    this.summary.set(null);
    this.error.set('');
    this.dupProgress.set({ stage: 'loading', done: 0, total: 0 });
    this.dupRunning.set(true);
    const settings: DupSettings = {
      exact: o.exact, copies: o.copies, sections: o.sections,
      sensitivity: o.sensitivity, minSectionSeconds: o.minSectionSeconds,
    };
    (window as any).myElectron.sendToMain('dup-start', items, settings);
  }

  cancelSearch(): void {
    (window as any).myElectron.sendToMain('dup-cancel');
  }

  pauseSearch(): void { (window as any).myElectron.sendToMain('dup-pause'); }
  resumeSearch(): void { (window as any).myElectron.sendToMain('dup-resume'); }

  // ---------------------------------------------------------------- thumbnails & storyboards

  private allThumbItems(): ThumbJobItem[] {
    return this.imageElementService.imageElements.filter(e => !e.deleted).map(e => ({
      ...this.toItem(e), screens: e.screens, height: e.height,
    }));
  }

  scanThumbs(): void {
    this.thumbScanning.set(true);
    (window as any).myElectron.sendToMain('thumbs-scan', this.allThumbItems());
  }

  repairThumbs(): void {
    this.thumbFailures.set([]);
    this.thumbFinished.set(false);
    this.thumbRunning.set(true);
    this.thumbProgress.set({ done: 0, total: 0, created: 0, offline: 0, failed: 0, current: '' });
    (window as any).myElectron.sendToMain('thumbs-repair', this.allThumbItems(), this.options().workers);
  }

  cancelThumbs(): void {
    (window as any).myElectron.sendToMain('thumbs-cancel');
    this.thumbRunning.set(false);
  }

  pauseThumbs(): void { (window as any).myElectron.sendToMain('thumbs-pause'); }
  resumeThumbs(): void { (window as any).myElectron.sendToMain('thumbs-resume'); }

  // ---------------------------------------------------------------- media info

  startMediaInfo(all: boolean): void {
    const items = this.imageElementService.imageElements
      .filter(e => !e.deleted && (all || !e.mediaInfoChecked))
      .map(e => this.toItem(e));
    this.mediaProgress.set({ done: 0, total: items.length, offline: 0, failed: 0 });
    this.mediaRunning.set(true);
    (window as any).myElectron.sendToMain('mediainfo-refresh', items, this.options().workers);
  }

  cancelMediaInfo(): void {
    (window as any).myElectron.sendToMain('mediainfo-cancel');
    this.mediaRunning.set(false);
  }

  pauseMediaInfo(): void { (window as any).myElectron.sendToMain('mediainfo-pause'); }
  resumeMediaInfo(): void { (window as any).myElectron.sendToMain('mediainfo-resume'); }

  // ---------------------------------------------------------------- check new files

  pickForCheck(mode: 'files' | 'folder'): void {
    (window as any).myElectron.sendToMain('check-pick', mode);
  }

  addDroppedPaths(paths: string[]): void {
    if (paths.length) { (window as any).myElectron.sendToMain('check-expand', paths); }
  }

  clearCheck(): void {
    this.checkPaths.set([]);
    this.checkResults.set([]);
    this.checkInfo.set(null);
    this.checkError.set('');
  }

  startCheck(paths?: string[]): void {
    const list = paths || this.checkPaths();
    if (!list.length) { return; }
    const o = this.options();
    // every library video takes part (also ones without duration) so identical files are always found
    const items = this.imageElementService.imageElements.filter(e => !e.deleted).map(e => this.toItem(e));
    this.checkResults.set([]);
    this.checkInfo.set(null);
    this.checkError.set('');
    this.checkProgress.set({ done: 0, total: list.length, current: '', stage: 'preparing' });
    this.checkRunning.set(true);
    (window as any).myElectron.sendToMain('check-start', list, items,
      { sensitivity: o.sensitivity, minSectionSeconds: o.minSectionSeconds } as CheckSettings);
  }

  cancelCheck(): void {
    (window as any).myElectron.sendToMain('check-cancel');
  }

  pauseCheck(): void { (window as any).myElectron.sendToMain('check-pause'); }
  resumeCheck(): void { (window as any).myElectron.sendToMain('check-resume'); }

  // ---------------------------------------------------------------- files indexed more than once

  checkMultiIndexed(): void {
    this.multiIndexRunning.set(true);
    const items = this.imageElementService.imageElements
      .filter(e => !e.deleted)
      .map(e => ({
        idx: e.index, inputSource: e.inputSource, partialPath: e.partialPath,
        fileName: e.fileName, hash: e.hash, fileSize: e.fileSize,
      }));
    (window as any).myElectron.sendToMain('multi-index-check', items);
  }

  /**
   * Remove the extra hub entries of one group: the first entry stays, the others are marked deleted
   * (the video file on disk is not touched; it is simply indexed once from now on)
   */
  removeExtraEntries(group: MultiIndexGroup): number {
    let removed = 0;
    group.members.slice(1).forEach((m) => {
      const e = this.imageElementService.imageElements[m.idx];
      if (e && !e.deleted) { e.deleted = true; e.selected = false; removed++; }
    });
    if (removed) {
      this.imageElementService.finalArrayNeedsSaving = true;
      this.deletedTick.update(v => v + 1);
      this.multiIndexReport.update(r => r ? { ...r, groups: r.groups.filter(g => g !== group), extraEntries: r.extraEntries - removed } : r);
    }
    return removed;
  }

  // ------------------------------------------------------------------------------------------

  element(idx: number): ImageElement | undefined {
    return this.imageElementService.imageElements[idx];
  }

  isOnline(e: ImageElement): boolean {
    return !!this.sourceFolderService.sourceFolderConnected[e.inputSource];
  }

  liveMembers(g: DupGroup): number[] {
    return g.members.filter(i => this.element(i) && !this.element(i).deleted);
  }

  /** The copy most worth keeping: biggest picture, then longest, then highest bitrate */
  bestOf(g: DupGroup): number {
    const members = this.liveMembers(g);
    let best = members[0];
    members.forEach(i => {
      const a = this.element(i), b = this.element(best);
      const score = (e: ImageElement) => e.width * e.height * 1e6 + e.duration * 1e3 + e.bitrate;
      if (score(a) > score(b)) { best = i; }
    });
    return best;
  }

  recycle(e: ImageElement): void {
    const base = this.sourceFolderService.selectedSourceFolder[e.inputSource].path;
    (window as any).myElectron.sendToMain('delete-video-file', base, e, false); // false => recycle bin, never permanent
  }

  exportCatalog(): void {
    const rows: string[][] = [[
      'Name', 'Folder', 'Source folder', 'Status', 'Size (MB)', 'Duration (s)', 'Width', 'Height',
      'FPS', 'Bitrate (kbps)', 'Stars', 'Tags', 'Notes', 'Modified'
    ]];
    this.imageElementService.imageElements.filter(e => !e.deleted).forEach(e => {
      const src = this.sourceFolderService.selectedSourceFolder[e.inputSource];
      rows.push([
        e.fileName, e.partialPath, src ? src.path : '',
        this.isOnline(e) ? 'online' : 'offline',
        (e.fileSize / 1048576).toFixed(1), String(Math.round(e.duration)),
        String(e.width), String(e.height), String(e.fps), String(e.bitrate),
        String(e.stars), (e.tags || []).join('; '), e.notes || '',
        e.mtime ? new Date(e.mtime).toISOString().slice(0, 10) : '',
      ]);
    });
    (window as any).myElectron.sendToMain('export-catalog-csv', rows);
  }
}
