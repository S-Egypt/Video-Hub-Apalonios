import { Injectable, NgZone, signal } from '@angular/core';

import { ImageElementService } from './image-element.service';
import { BulkActionsService } from './bulk-actions.service';
import { SourceFolderService } from '../components/statistics/source-folder.service';
import { FilePathService } from '../components/views/file-path.service';
import { normPath } from '../components/views/table/table-columns';

import type { DriveInfo } from '../../../interfaces/duplicates.interface';
import type { FolderExtractSettings, FolderFilters } from '../../../interfaces/folder-extract';

export interface SyncEvent { inputSource: number; added: number; removed: number; at: number; }

const STORAGE_KEY = 'vha-drive-options';

export const DEFAULT_DRIVE_EXCLUDES: string[] = [
  '$RECYCLE.BIN', 'System Volume Information', 'Windows', 'Program Files', 'Program Files (x86)', 'ProgramData',
  'Recovery', '$Windows.~BT', '$Windows.~WS', 'MSOCache', 'AppData', 'node_modules', '.git', '.Trash', '.Trashes',
  '.Spotlight-V100', '.fseventsd', 'lost+found',
];

/**
 * Whole drives as hub sources + background monitoring / auto-sync.
 * (the monitoring itself lives in node: native recursive watcher, reconnect detection, periodic re-scan)
 */
@Injectable({ providedIn: 'root' })
export class DrivesService {

  drives = signal<DriveInfo[]>([]);
  syncLog = signal<SyncEvent[]>([]);
  lastSync = signal<Record<number, number>>({});

  excludesText = signal<string>(DEFAULT_DRIVE_EXCLUDES.join('\n'));
  resyncMinutes = signal<number>(30);

  constructor(
    private imageElementService: ImageElementService,
    private sourceFolderService: SourceFolderService,
    private filePathService: FilePathService,
    private bulk: BulkActionsService,
    private zone: NgZone,
  ) {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (saved) {
        if (typeof saved.excludes === 'string') { this.excludesText.set(saved.excludes); }
        if (typeof saved.resync === 'number') { this.resyncMinutes.set(saved.resync); }
      }
    } catch (e) { /* ignore */ }
    this.pushOptions();

    const on = (channel: string, fn: (...a: any[]) => void) =>
      (window as any).myElectron.receiveFromMain(channel, (...args: any[]) => this.zone.run(() => fn(...args)));

    on('drives-result', (list: DriveInfo[]) => { this.drives.set(list); });

    on('drive-sync-event', (e: SyncEvent) => {
      this.syncLog.update(l => [e, ...l].slice(0, 60));
      this.lastSync.update(m => ({ ...m, [e.inputSource]: e.at }));
    });

    on('directory-now-connected', (idx: number) => {
      this.sourceFolderService.sourceFolderConnected[idx] = true;
      this.bulk.viewRefresh.update(v => v + 1);
    });

    on('directory-now-disconnected', (idx: number) => {
      this.sourceFolderService.sourceFolderConnected[idx] = false;
      this.bulk.viewRefresh.update(v => v + 1);
    });

    // files that vanished from a monitored / rescanned source (never sent when a drive was merely unplugged)
    on('files-removed', (idx: number, fullPaths: string[]) => {
      if (this.sourceFolderService.sourceFolderConnected[idx] === false) { return; }   // offline: never a deletion
      const gone = new Set<string>(fullPaths.map(normPath));
      let changed = 0;
      this.imageElementService.imageElements.forEach(e => {
        // tslint:disable-next-line:triple-equals
        if (e.deleted || e.inputSource != idx) { return; }
        if (gone.has(normPath(this.filePathService.getPathFromImageElement(e)))) { e.deleted = true; e.selected = false; changed++; }
      });
      if (changed) {
        this.imageElementService.finalArrayNeedsSaving = true;
        this.bulk.viewRefresh.update(v => v + 1);
        this.bulk.refresh();
      }
    });
  }

  excludeList(): string[] {
    return this.excludesText().split(/\r?\n/).map(x => x.trim()).filter(x => !!x);
  }

  pushOptions(): void {
    (window as any).myElectron.sendToMain('set-drive-options', this.excludeList(), this.resyncMinutes());
  }

  saveOptions(excludes: string, resync: number): void {
    this.excludesText.set(excludes);
    this.resyncMinutes.set(resync);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ excludes, resync })); } catch (e) { /* ignore */ }
    this.pushOptions();
  }

  resetExcludes(): void { this.saveOptions(DEFAULT_DRIVE_EXCLUDES.join('\n'), this.resyncMinutes()); }

  /** remove videos from the hub whose files no longer exist, even if that is most of them (the user asked for it) */
  cleanupMissing(idx: number): void { (window as any).myElectron.sendToMain('cleanup-missing', idx); }

  /** look at every source right now and correct a status that got out of step */
  checkNow(): void { (window as any).myElectron.sendToMain('check-folders-now'); }

  refreshDrives(): void { (window as any).myElectron.sendToMain('drives-list'); }

  sourceIndexOf(path: string): number | null {
    const target = normPath(path);
    const src = this.sourceFolderService.selectedSourceFolder;
    for (const key of Object.keys(src)) {
      if (normPath(src[key].path) === target) { return parseInt(key, 10); }
    }
    return null;
  }

  /** add a drive / folder as a new source of the current hub; optionally keep it in sync in the background */
  addSource(path: string, monitor: boolean, extract?: FolderExtractSettings, filters?: FolderFilters): number | null {
    if (this.sourceIndexOf(path) !== null) { return null; }
    const src = this.sourceFolderService.selectedSourceFolder;
    const keys = Object.keys(src).map(k => parseInt(k, 10));
    const next = keys.length ? Math.max(...keys) + 1 : 0;

    src[next] = { path, watch: monitor, ...(extract ? { extract } : {}), ...(filters ? { filters } : {}) };
    this.sourceFolderService.sourceFolderConnected[next] = true;
    this.imageElementService.finalArrayNeedsSaving = true;
    this.bulk.viewRefresh.update(v => v + 1);                 // lists of folders re-read the sources
    (window as any).myElectron.sendToMain('start-watching-folder', String(next), path, monitor, extract, filters);
    return next;
  }

  setMonitor(idx: number, on: boolean): void {
    const folder = this.sourceFolderService.selectedSourceFolder[idx];
    if (!folder) { return; }
    folder.watch = on;
    this.imageElementService.finalArrayNeedsSaving = true;
    if (on) { (window as any).myElectron.sendToMain('start-watching-folder', String(idx), folder.path, true); }
    else { (window as any).myElectron.sendToMain('stop-watching-folder', idx); }
  }

  rescan(idx: number): void {
    const folder = this.sourceFolderService.selectedSourceFolder[idx];
    if (folder) { (window as any).myElectron.sendToMain('start-watching-folder', String(idx), folder.path, !!folder.watch); }
  }
}
