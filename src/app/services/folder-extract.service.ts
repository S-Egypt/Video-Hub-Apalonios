import { Injectable, NgZone, signal } from '@angular/core';

import { DuplicatesService } from './duplicates.service';
import { ImageElementService } from './image-element.service';
import { LibraryUiService } from './library-ui.service';
import { BulkActionsService } from './bulk-actions.service';
import { SourceFolderService } from '../components/statistics/source-folder.service';

import { filtersActive, matchesFilters, resolveFolder } from '../../../interfaces/folder-extract';
import type { ExtractKinds, FolderExtractSettings, FolderFilters, FolderScan } from '../../../interfaces/folder-extract';
import type { ThumbJobItem } from '../../../interfaces/duplicates.interface';

export type FolderDialogState =
  | { mode: 'add'; path: string; monitor: boolean }
  | { mode: 'edit'; idx: number }
  | { mode: 'extract'; idx: number };

/**
 * Per-folder extraction: which aspects (thumbnail / storyboard / clips / fingerprint) and which settings each source
 * folder uses, what is already extracted, and jobs that create or re-create data for ONE folder.
 */
@Injectable({ providedIn: 'root' })
export class FolderExtractService {

  scans = signal<Record<number, FolderScan>>({});
  scanning = signal<Record<number, boolean>>({});
  dialog = signal<FolderDialogState | null>(null);
  message = signal('');
  /** the folder the running / last job works on */
  jobFolder = signal<number | null>(null);

  private pending = new Map<number, ((s: FolderScan) => void)[]>();
  /** index this folder's fingerprints when the picture / clip job has finished (never both at the same time) */
  fingerprintAfterJob: number | null = null;

  constructor(
    private dup: DuplicatesService,
    private imageElementService: ImageElementService,
    private sourceFolderService: SourceFolderService,
    private library: LibraryUiService,
    private bulk: BulkActionsService,
    private zone: NgZone,
  ) {
    const on = (channel: string, fn: (...a: any[]) => void) =>
      (window as any).myElectron.receiveFromMain(channel, (...args: any[]) => this.zone.run(() => fn(...args)));

    on('folder-scan-result', (r: FolderScan) => {
      this.scans.update(m => ({ ...m, [r.inputSource]: r }));
      this.scanning.update(m => ({ ...m, [r.inputSource]: false }));
      (this.pending.get(r.inputSource) || []).forEach(resolve => resolve(r));
      this.pending.delete(r.inputSource);
    });

    // a rebuilt storyboard has the number of screenshots of the new settings; the hover preview needs that number
    on('folder-screens', (list: { idx: number, screens: number }[]) => {
      list.forEach(u => { const e = this.imageElementService.imageElements[u.idx]; if (e) { e.screens = u.screens; } });
      this.imageElementService.finalArrayNeedsSaving = true;
    });

    // after a scan / import has finished the counts on the Folders tab are out of date
    on('import-progress-update', (_c: number, _t: number, stage: string) => {
      if (stage === 'done') { setTimeout(() => this.scanAll(), 3000); }
    });

    on('thumbs-finished', () => {
      const idx = this.jobFolder();
      if (idx !== null) { this.scan(idx); }
      if (this.fingerprintAfterJob !== null) {
        const f = this.fingerprintAfterJob;
        this.fingerprintAfterJob = null;
        this.dup.startIndexing(f);
      }
    });
  }

  // ---------------------------------------------------------------------------------------------------------------------

  resolved(idx: number) {
    return resolveFolder(this.sourceFolderService.selectedSourceFolder[idx], this.library.hubSettings());
  }

  private itemsOf(idx: number | null): ThumbJobItem[] {
    return this.imageElementService.imageElements
      .filter(e => !e.deleted && (idx === null || e.inputSource === idx))
      .map(e => ({
        idx: e.index, hash: e.hash, inputSource: e.inputSource, partialPath: e.partialPath, fileName: e.fileName,
        duration: e.duration, fileSize: e.fileSize, screens: e.screens, height: e.height,
        profile: this.dup.profileFor(e.inputSource),
      }));
  }

  videosIn(idx: number): number {
    return this.imageElementService.imageElements.filter(e => !e.deleted && e.inputSource === idx).length;
  }

  // ---------------------------------------------------------------------------------------------------------------------

  scan(idx: number): Promise<FolderScan> {
    return new Promise((resolve) => {
      const list = this.pending.get(idx) || [];
      list.push(resolve);
      this.pending.set(idx, list);
      this.scanning.update(m => ({ ...m, [idx]: true }));
      (window as any).myElectron.sendToMain('folder-scan', idx, this.itemsOf(idx));
    });
  }

  scanAll(): void {
    Object.keys(this.sourceFolderService.selectedSourceFolder).forEach(k => this.scan(parseInt(k, 10)));
  }

  /** remember the folder's choices (saved with the hub) and tell the extraction process */
  setExtract(idx: number, extract: FolderExtractSettings): void {
    const folder = this.sourceFolderService.selectedSourceFolder[idx];
    if (!folder) { return; }
    folder.extract = extract;
    this.imageElementService.finalArrayNeedsSaving = true;
    (window as any).myElectron.sendToMain('set-folder-extract', idx, extract);
  }

  /** remember the folder's filters (saved with the hub) and tell the import process */
  setFilters(idx: number, filters: FolderFilters | undefined): void {
    const folder = this.sourceFolderService.selectedSourceFolder[idx];
    if (!folder) { return; }
    const active = filtersActive(filters) ? filters : undefined;
    if (active) { folder.filters = active; } else { delete folder.filters; }
    this.imageElementService.finalArrayNeedsSaving = true;
    (window as any).myElectron.sendToMain('set-folder-filters', idx, active || null);
  }

  /** videos of this folder that are in the hub but would not pass the given filters */
  nonMatching(idx: number, filters: FolderFilters | undefined) {
    if (!filtersActive(filters)) { return []; }
    return this.imageElementService.imageElements.filter(e =>
      !e.deleted && e.inputSource === idx && !matchesFilters(e.fileName, e.duration, filters, e.fps));
  }

  /** take them out of the hub (the files on disk are never touched) */
  removeNonMatching(idx: number, filters: FolderFilters | undefined): number {
    const list = this.nonMatching(idx, filters);
    list.forEach(e => { e.deleted = true; e.selected = false; });
    if (list.length) {
      this.imageElementService.finalArrayNeedsSaving = true;
      this.bulk.viewRefresh.update(v => v + 1);
      this.bulk.refresh();
    }
    return list.length;
  }

  /** look at the folder again (new files are imported with the current filters and settings) */
  rescan(idx: number): void {
    const folder = this.sourceFolderService.selectedSourceFolder[idx];
    if (folder) { (window as any).myElectron.sendToMain('start-watching-folder', String(idx), folder.path, !!folder.watch); }
  }

  /**
   * Create (`kinds`) and/or re-create (`overwrite`) pictures / clips for one folder.
   * Anything not named here is left exactly as it is.
   */
  runJob(idx: number, kinds: ExtractKinds, overwrite: ExtractKinds): void {
    if (!kinds.thumbnail && !kinds.storyboard && !kinds.clips) { return; }
    this.jobFolder.set(idx);
    this.dup.thumbFailures.set([]);
    this.dup.thumbFinished.set(false);
    this.dup.thumbRunning.set(true);
    this.dup.thumbProgress.set({ done: 0, total: 0, created: 0, offline: 0, failed: 0, current: '' });
    (window as any).myElectron.sendToMain(
      'thumbs-repair', this.itemsOf(idx), this.dup.options().workers, { kinds, overwrite, onlyInputSource: idx }
    );
  }

  indexFingerprints(idx: number): void {
    this.jobFolder.set(idx);
    this.dup.startIndexing(idx);
  }

  // ---------------------------------------------------------------------------------------------------------------------

  openAdd(path: string, monitor: boolean = false): void {
    this.dialog.set({ mode: 'add', path, monitor });
    this.library.show('folders');
  }

  openEdit(idx: number): void { this.dialog.set({ mode: 'edit', idx }); this.library.show('folders'); }

  openExtract(idx: number): void { this.dialog.set({ mode: 'extract', idx }); this.library.show('folders'); }

  close(): void { this.dialog.set(null); }
}
