import { Injectable, NgZone, signal } from '@angular/core';

import { ImageElementService } from './image-element.service';
import { PipeSideEffectService } from '../pipes/pipe-side-effect.service';
import { SourceFolderService } from '../components/statistics/source-folder.service';
import { ManualTagsService } from '../components/tags-manual/manual-tags.service';
import { FilePathService } from '../components/views/file-path.service';
import { normPath } from '../components/views/table/table-columns';

import type { ImageElement } from '../../../interfaces/final-object.interface';
import type { CopyOptions, CopyPolicy, MoveJob, MoveResult } from '../../../interfaces/duplicates.interface';

/** the IrfanView-style move / copy dialog: what is being moved or copied and the destination list */
export interface FileOpRequest {
  kind: 'move' | 'copy';
  items: ImageElement[];
  dests: string[];       // remembered destinations of this action (max 14, like IrfanView)
  selected: number;      // index into `dests` (or -1)
}

const DEST_LIMIT = 14;

/**
 * Actions on many videos at once (table view checkboxes, duplicate results ...)
 */
@Injectable({ providedIn: 'root' })
export class BulkActionsService {

  selectedCount = signal(0);
  tagsInSelection = signal<string[]>([]);
  message = signal('');
  moveState = signal<{ done: number, total: number, failed: number } | null>(null);
  copyState = signal<{ done: number, total: number, failed: number } | null>(null);
  /** bumped when elements were removed / changed so the gallery re-runs its filters */
  viewRefresh = signal(0);
  /** the move / copy dialog (IrfanView style) */
  fileOp = signal<FileOpRequest | null>(null);

  private lastToggled: ImageElement | null = null;
  private pickCallbacks = new Map<string, (folder: string) => void>();
  private moveInfo = { total: 0, done: 0, failed: 0, outsideLibrary: 0 };
  private copyInfo = { total: 0, done: 0, failed: 0 };

  constructor(
    private imageElementService: ImageElementService,
    private pipeSideEffectService: PipeSideEffectService,
    private sourceFolderService: SourceFolderService,
    private manualTagsService: ManualTagsService,
    private filePathService: FilePathService,
    private zone: NgZone,
  ) {
    const on = (channel: string, fn: (...a: any[]) => void) =>
      (window as any).myElectron.receiveFromMain(channel, (...args: any[]) => this.zone.run(() => fn(...args)));

    on('picked-folder', (purpose: string, folder: string) => {
      const cb = this.pickCallbacks.get(purpose);
      this.pickCallbacks.delete(purpose);
      if (cb) { cb(folder); }
    });

    on('files-moved', (res: MoveResult) => {
      const e = this.imageElementService.imageElements[res.idx];
      if (res.ok && e && !res.shortcut) { this.applyMove(e, res.to); } else { if (!res.ok) { this.moveInfo.failed++; } }
      this.moveInfo.done++;
      this.moveState.set({ done: this.moveInfo.done, total: this.moveInfo.total, failed: this.moveInfo.failed });
    });

    on('files-move-finished', (r: { ok: number, failed: number }) => {
      this.moveState.set(null);
      const out = this.moveInfo.outsideLibrary;
      this.message.set(
        `Moved ${r.ok} file${r.ok === 1 ? '' : 's'}` + (r.failed ? `, ${r.failed} failed` : '') +
        (out ? ` – ${out} left the library folders and were removed from the hub` : '')
      );
      this.imageElementService.finalArrayNeedsSaving = true;
      this.viewRefresh.update(v => v + 1);
      this.refresh();
    });

    on('files-copied', (res: MoveResult) => {
      if (!res.ok) { this.copyInfo.failed++; }
      this.copyInfo.done++;
      this.copyState.set({ done: this.copyInfo.done, total: this.copyInfo.total, failed: this.copyInfo.failed });
    });

    on('files-copy-finished', (r: { ok: number, failed: number }) => {
      this.copyState.set(null);
      this.message.set(`Copied ${r.ok} file${r.ok === 1 ? '' : 's'}` + (r.failed ? `, ${r.failed} failed` : ''));
      this.viewRefresh.update(v => v + 1);
    });

    on('file-deleted', () => { this.refresh(); });
  }

  // ---------------------------------------------------------------- selection

  selected(): ImageElement[] {
    return this.imageElementService.imageElements.filter(e => e.selected && !e.deleted && e.cleanName !== '*FOLDER*');
  }

  refresh(): void {
    const sel = this.selected();
    this.selectedCount.set(sel.length);
    const tags = new Set<string>();
    sel.forEach(e => (e.tags || []).forEach(t => tags.add(t)));
    this.tagsInSelection.set(Array.from(tags).sort());
  }

  toggle(item: ImageElement, ev: MouseEvent, visible: ImageElement[]): void {
    if (ev.shiftKey && this.lastToggled) {
      const a = visible.indexOf(this.lastToggled), b = visible.indexOf(item);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        const on = !item.selected;
        for (let i = lo; i <= hi; i++) { visible[i].selected = on; }
      } else { item.selected = !item.selected; }
    } else {
      item.selected = !item.selected;
    }
    this.lastToggled = item;
    this.refresh();
  }

  selectAllVisible(): void { this.pipeSideEffectService.selectAll(); this.refresh(); }

  clear(): void {
    this.imageElementService.imageElements.forEach(e => { e.selected = false; });
    this.lastToggled = null;
    this.refresh();
  }

  toggleAll(): void { this.selectedCount() > 0 ? this.clear() : this.selectAllVisible(); }

  invertSelection(): void {
    this.pipeSideEffectService.galleryShowing.forEach(e => { e.selected = !e.selected; });
    this.refresh();
  }

  // ---------------------------------------------------------------- favorite / rating / tags

  setStars(value: number, items?: ImageElement[]): void {
    (items || this.selected()).forEach(e => {
      if (e.stars !== value) { this.imageElementService.HandleEmission({ index: e.index, stars: value as any }); }
    });
    this.refresh();
  }

  favorite(on: boolean, items?: ImageElement[]): void { this.setStars(on ? 5.5 : 0.5, items); }

  addTag(tag: string, items?: ImageElement[]): void {
    tag = (tag || '').trim();
    if (!tag) { return; }
    (items || this.selected()).forEach(e => {
      if (!e.tags || !e.tags.includes(tag)) {
        this.manualTagsService.addTag(tag);
        this.imageElementService.HandleEmission({ type: 'add', index: e.index, tag });
      }
    });
    this.refresh();
  }

  removeTag(tag: string, items?: ImageElement[]): void {
    (items || this.selected()).forEach(e => {
      if (e.tags && e.tags.includes(tag)) {
        this.imageElementService.HandleEmission({ type: 'remove', index: e.index, tag });
        this.manualTagsService.removeTag(tag);
      }
    });
    this.refresh();
  }

  // ---------------------------------------------------------------- files

  fullPath(e: ImageElement): string { return this.filePathService.getPathFromImageElement(e); }

  isOnline(e: ImageElement): boolean { return !!this.sourceFolderService.sourceFolderConnected[e.inputSource]; }

  recycle(items?: ImageElement[]): number {
    const list = (items || this.selected()).filter(e => this.isOnline(e));
    list.forEach(e => {
      const base = this.sourceFolderService.selectedSourceFolder[e.inputSource].path;
      (window as any).myElectron.sendToMain('delete-video-file', base, e, false); // recycle bin, never permanent
    });
    return list.length;
  }

  open(appState: any, items?: ImageElement[]): void {
    const list = (items || this.selected()).filter(e => this.isOnline(e));
    if (!list.length) { this.message.set('None of the selected videos is on a connected drive.'); return; }
    const files = list.map(e => this.fullPath(e));
    list.forEach(e => this.imageElementService.updateNumberOfTimesPlayed(e.index));
    const exec = appState && appState.preferredVideoPlayer;
    if (files.length === 1 && !exec) { (window as any).myElectron.sendToMain('open-media-file', files[0]); return; }
    (window as any).myElectron.sendToMain('open-many-files', exec || '', files, (appState && appState.videoPlayerArgs) || '');
  }

  copyPaths(items?: ImageElement[]): void {
    const text = (items || this.selected()).map(e => this.fullPath(e)).join('\n');
    const done = () => this.message.set('Paths copied to the clipboard.');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => this.legacyCopy(text, done));
    } else { this.legacyCopy(text, done); }
  }

  private legacyCopy(text: string, done: () => void): void {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { /* ignore */ }
    document.body.removeChild(ta);
  }

  catalogRows(items: ImageElement[]): string[][] {
    const rows: string[][] = [[
      'Name', 'Folder', 'Source folder', 'Status', 'Size (MB)', 'Duration (s)', 'Width', 'Height', 'FPS',
      'Bitrate (Mb/s)', 'Audio codec', 'Audio kb/s', 'Video codec', 'Rating', 'Tags', 'Notes', 'Modified',
    ]];
    items.forEach(e => {
      const src = this.sourceFolderService.selectedSourceFolder[e.inputSource];
      rows.push([
        e.fileName, e.partialPath, src ? src.path : '', this.isOnline(e) ? 'online' : 'offline',
        (e.fileSize / 1048576).toFixed(1), String(Math.round(e.duration)), String(e.width), String(e.height), String(e.fps),
        e.duration > 0 ? (e.fileSize * 8 / e.duration / 1e6).toFixed(2) : '',
        e.audioCodec || '', e.audioBitrate ? String(e.audioBitrate) : '', e.videoCodec || '',
        String(e.stars), (e.tags || []).join('; '), e.notes || '',
        e.mtime ? new Date(e.mtime).toISOString().slice(0, 10) : '',
      ]);
    });
    return rows;
  }

  exportCsv(items?: ImageElement[]): void {
    (window as any).myElectron.sendToMain('export-catalog-csv', this.catalogRows(items || this.selected()));
  }

  // ---------------------------------------------------------------- move / copy (IrfanView-style dialog)

  pickFolder(title: string, callback: (folder: string) => void): void {
    const purpose = 'pick-' + Date.now() + '-' + Math.round(Math.random() * 1e6);
    this.pickCallbacks.set(purpose, callback);
    (window as any).myElectron.sendToMain('pick-folder', purpose, title);
  }

  /** remembered destinations of one action ('move' / 'copy'), most recently used first */
  rememberedDests(kind: 'move' | 'copy'): string[] {
    try { return JSON.parse(localStorage.getItem('vha-file-dests:' + kind) || '[]'); } catch (e) { return []; }
  }

  private rememberDest(kind: 'move' | 'copy', dest: string): void {
    const list = [dest, ...this.rememberedDests(kind).filter((d) => d !== dest)].slice(0, DEST_LIMIT);
    try {
      localStorage.setItem('vha-file-dests:' + kind, JSON.stringify(list));
      localStorage.setItem('vha-file-last:' + kind, dest);
    } catch (e) { /* ignore */ }
  }

  /** the destination that was used last time (pre-selected when the dialog opens) */
  lastDest(kind: 'move' | 'copy'): string {
    try { return localStorage.getItem('vha-file-last:' + kind) || ''; } catch (e) { return ''; }
  }

  /** open the IrfanView-style dialog: list of destinations, browse, folder numbers, policy */
  openFileOp(kind: 'move' | 'copy', items?: ImageElement[]): void {
    const list = items || this.selected();
    const online = list.filter(e => this.isOnline(e));
    if (!online.length) { this.message.set('None of these videos is on a connected drive.'); return; }
    const dests = this.rememberedDests(kind);
    const last = this.lastDest(kind);
    const selected = last ? dests.indexOf(last) : (dests.length ? 0 : -1);
    this.fileOp.set({ kind, items: online, dests, selected });
  }

  moveSelected(): void { this.openFileOp('move'); }

  copySelected(): void { this.openFileOp('copy'); }

  cancelFileOp(): void { this.fileOp.set(null); }

  /** browse for one destination row (adds a row when needed) */
  browseFileOpDest(i: number): void {
    const req = this.fileOp();
    if (!req) { return; }
    this.pickFolder(req.kind === 'move' ? 'Move the videos to…' : 'Copy the videos to…', (dest) => {
      this.fileOp.update(cur => {
        if (!cur) { return cur; }
        const dests = cur.dests.slice();
        if (i >= 0 && i < dests.length) { dests[i] = dest; } else { dests.push(dest); }
        return { ...cur, dests, selected: i >= 0 && i < dests.length ? i : dests.length - 1 };
      });
    });
  }

  selectFileOpDest(i: number): void {
    this.fileOp.update(cur => cur ? { ...cur, selected: i } : cur);
  }

  /** run the move / copy: `dest` is the chosen folder, `options` the policy and shortcut choice */
  performFileOp(dest: string, options: CopyOptions): void {
    const req = this.fileOp();
    if (!req || !dest) { return; }
    const items = req.items;
    this.fileOp.set(null);
    this.rememberDest(req.kind, dest);

    if (req.kind === 'move') {
      this.moveInfo = { total: items.length, done: 0, failed: 0, outsideLibrary: 0 };
      this.moveState.set({ done: 0, total: items.length, failed: 0 });
      const jobs: MoveJob[] = items.map(e => ({ idx: e.index, from: this.fullPath(e) }));
      (window as any).myElectron.sendToMain('move-files', jobs, dest, options);
    } else {
      this.copyInfo = { total: items.length, done: 0, failed: 0 };
      this.copyState.set({ done: 0, total: items.length, failed: 0 });
      const jobs: MoveJob[] = items.map(e => ({ idx: e.index, from: this.fullPath(e) }));
      (window as any).myElectron.sendToMain('copy-files', jobs, dest, options);
    }
  }

  /** move without the dialog (used by other screens) */
  moveElements(items: ImageElement[], dest: string, options?: CopyOptions): void {
    const online = items.filter(e => this.isOnline(e));
    const skipped = items.length - online.length;
    if (!online.length) { this.message.set('None of these videos is on a connected drive.'); return; }
    this.moveInfo = { total: online.length, done: 0, failed: 0, outsideLibrary: 0 };
    this.moveState.set({ done: 0, total: online.length, failed: 0 });
    if (skipped) { this.message.set(`${skipped} offline video${skipped === 1 ? '' : 's'} skipped.`); }
    this.rememberDest('move', dest);
    const jobs: MoveJob[] = online.map(e => ({ idx: e.index, from: this.fullPath(e) }));
    (window as any).myElectron.sendToMain('move-files', jobs, dest, options || { policy: 'rename', shortcuts: false });
  }

  /** update the hub entry after the file moved on disk (tags, stars, thumbnails stay: they follow the hash) */
  private applyMove(e: ImageElement, to: string): void {
    const target = normPath(to);
    let bestKey: string | null = null, bestLen = -1, bestBase = '';

    Object.keys(this.sourceFolderService.selectedSourceFolder).forEach(key => {
      const base = normPath(this.sourceFolderService.selectedSourceFolder[key].path);
      if ((target === base || target.startsWith(base + '/')) && base.length > bestLen) {
        bestKey = key; bestLen = base.length; bestBase = base;
      }
    });

    if (bestKey === null) {               // moved outside every library folder
      e.deleted = true;
      e.selected = false;
      this.moveInfo.outsideLibrary++;
      return;
    }

    const rel = target.slice(bestBase.length);                 // `/Sub/Folder/file.mp4`
    const dir = rel.slice(0, rel.lastIndexOf('/'));            // `/Sub/Folder` or ``
    e.inputSource = parseInt(bestKey, 10);
    e.partialPath = dir === '' ? '/' : dir;
    e.fileName = rel.slice(rel.lastIndexOf('/') + 1);
  }
}
