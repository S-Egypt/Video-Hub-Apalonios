import { Component, computed, input, signal } from '@angular/core';

import { DuplicatesService } from '../../services/duplicates.service';
import { SourceFolderService } from '../statistics/source-folder.service';
import { ImageElementService } from '../../services/image-element.service';
import { FilePathService } from '../views/file-path.service';
import { BulkActionsService } from '../../services/bulk-actions.service';
import { LibraryUiService } from '../../services/library-ui.service';
import { bitrateText, normPath } from '../views/table/table-columns';
import { SAMPLING_INTERVALS, planSampling } from '../../../../interfaces/folder-extract';

import type { ImageElement } from '../../../../interfaces/final-object.interface';
import type { CheckMatch, CheckRelation, CheckResult, DupGroup, DupMatch, MultiIndexGroup } from '../../../../interfaces/duplicates.interface';

const PAGE_SIZE = 15; // only a handful of groups are rendered at a time => low renderer memory

@Component({
  standalone: false,
  selector: 'app-duplicates',
  templateUrl: './duplicates.component.html',
  styleUrls: ['./duplicates.component.scss'],
})
export class DuplicatesComponent {

  readonly appState = input<any>();
  readonly settingsButtons = input<any>();
  /** which part of the library manager this instance shows */
  readonly mode = input<'duplicates' | 'check' | 'maintenance'>('duplicates');

  kindFilter = signal<'all' | 'exact' | 'copy' | 'section'>('all');
  onlyDuplicates = signal(true);
  dragging = signal(false);
  page = signal(0);
  selected = signal<Set<number>>(new Set());

  // advanced result controls
  minSimilarity = signal(0);
  minSizeMb = signal(0);
  crossFolderOnly = signal(false);
  onlineOnly = signal(false);
  showIgnored = signal(false);
  sortBy = signal<'space' | 'members' | 'similarity' | 'duration'>('space');
  keepRule = signal<'quality' | 'largest' | 'smallest' | 'longest' | 'newest' | 'oldest' | 'folder'>('quality');
  preferFolder = signal('');
  includeClips = signal(false);
  ignored = signal<Set<string>>(this.loadIgnored());
  confirmingRecycle = signal(false);

  readonly samplingIntervals = SAMPLING_INTERVALS;

  /** e.g. "a 120 minute video gets 10 samples, one every 12 minutes" */
  longExample(): string {
    const o = this.dup.options();
    const n = Math.floor(+o.longSamples || 0), m = +o.longMinutes || 40;
    if (n < 3) { return n > 0 ? 'Use at least 3 samples.' : 'No limit: long videos are sampled with the normal interval.'; }
    const minutes = Math.max(120, m + 20);
    const p = planSampling(minutes * 60, { interval: o.interval, longSamples: n, longMinutes: m });
    return p.adaptiveN > 0
      ? `Example: a ${minutes} minute video gets ${p.count} samples, one every ${Math.round(p.interval / 60 * 100) / 100} minutes.`
      : `With this interval a ${minutes} minute video needs only ${p.count} samples anyway.`;
  }

  constructor(
    public dup: DuplicatesService,
    public sourceFolderService: SourceFolderService,
    public imageElementService: ImageElementService,
    private filePathService: FilePathService,
    public bulk: BulkActionsService,
    private library: LibraryUiService,
  ) {
    this.dup.refreshStats();
  }

  // ---------------------------------------------------------------- library overview

  folders = computed(() => {
    this.dup.deletedTick();
    const rows: { key: string, path: string, online: boolean, videos: number, bytes: number }[] = [];
    const src = this.sourceFolderService.selectedSourceFolder;
    Object.keys(src).forEach((k: string) => {
      let videos = 0, bytes = 0;
      this.imageElementService.imageElements.forEach((e: ImageElement) => {
        // tslint:disable-next-line:triple-equals
        if (!e.deleted && e.inputSource == (k as any)) { videos++; bytes += e.fileSize; }
      });
      rows.push({ key: k, path: src[k].path, online: !!this.sourceFolderService.sourceFolderConnected[k], videos, bytes });
    });
    return rows;
  });

  totalVideos(): number {
    return this.imageElementService.imageElements.filter(e => !e.deleted && e.duration > 0).length;
  }

  fpPercent(): number {
    const t = this.totalVideos();
    return t ? Math.min(100, Math.round(this.dup.fpIndexedCount() / t * 100)) : 0;
  }

  // ---------------------------------------------------------------- results

  private ignoreKey(): string { return 'vha-dup-ignore:' + ((this.appState() && this.appState().hubName) || ''); }

  private loadIgnored(): Set<string> {
    try { return new Set<string>(JSON.parse(localStorage.getItem(this.ignoreKey()) || '[]')); } catch (e) { return new Set(); }
  }

  private saveIgnored(s: Set<string>): void {
    this.ignored.set(s);
    try { localStorage.setItem(this.ignoreKey(), JSON.stringify(Array.from(s))); } catch (e) { /* ignore */ }
  }

  groupSignature(g: DupGroup): string {
    return g.members.map(i => (this.dup.element(i) || { hash: String(i) }).hash).sort().join('|');
  }

  isIgnored(g: DupGroup): boolean { return this.ignored().has(this.groupSignature(g)); }

  ignoreGroup(g: DupGroup): void { this.saveIgnored(new Set(this.ignored()).add(this.groupSignature(g))); }

  clearIgnored(): void { this.saveIgnored(new Set()); }

  /** average similarity of a group in percent (identical files = 100) */
  groupSimilarity(g: DupGroup): number {
    if (!g.matches.length) { return 100; }
    return Math.round(g.matches.reduce((a, m) => a + m.similarity, 0) / g.matches.length * 100);
  }

  /** the copy that stays, according to the chosen rule */
  keeperOf(g: DupGroup): number {
    const live = this.dup.liveMembers(g);
    if (!live.length) { return -1; }
    const E = (i: number) => this.dup.element(i);
    const by = (score: (e: ImageElement) => number) => live.reduce((best, i) => score(E(i)) > score(E(best)) ? i : best, live[0]);

    if (g.kind === 'section') { return by(e => e.duration); }   // keep the longer video, the clip is the redundant one
    switch (this.keepRule()) {
      case 'largest': return by(e => e.fileSize);
      case 'smallest': return by(e => -e.fileSize);
      case 'longest': return by(e => e.duration);
      case 'newest': return by(e => e.mtime);
      case 'oldest': return by(e => -e.mtime);
      case 'folder': {
        const pref = normPath(this.preferFolder());
        const hit = pref ? live.find(i => normPath(this.fullPath(E(i))).startsWith(pref + '/')) : undefined;
        return hit !== undefined ? hit : this.dup.bestOf(g);
      }
      default: return this.dup.bestOf(g);
    }
  }

  groupReclaimable(g: DupGroup): number {
    if (g.kind === 'section' && !this.includeClips()) { return 0; }
    const keep = this.keeperOf(g);
    return this.dup.liveMembers(g).filter(i => i !== keep).reduce((a, i) => a + (this.dup.element(i).fileSize || 0), 0);
  }

  private sameFolder(g: DupGroup): boolean {
    const keys = new Set(this.dup.liveMembers(g).map(i => { const e = this.dup.element(i); return e.inputSource + '|' + e.partialPath; }));
    return keys.size <= 1;
  }

  visibleGroups = computed(() => {
    this.dup.deletedTick();
    const s = this.dup.summary();
    if (!s) { return [] as DupGroup[]; }
    const k = this.kindFilter();
    const showIgn = this.showIgnored();
    const ignoredSet = this.ignored();
    const minSim = this.minSimilarity();
    const minSize = this.minSizeMb() * 1048576;
    const cross = this.crossFolderOnly();
    const onlineOnly = this.onlineOnly();

    const list = s.groups.filter((g: DupGroup) => {
      if (k !== 'all' && g.kind !== k) { return false; }
      const live = this.dup.liveMembers(g);
      if (live.length < 2) { return false; }
      if (!showIgn && ignoredSet.has(this.groupSignature(g))) { return false; }
      if (minSim && this.groupSimilarity(g) < minSim) { return false; }
      if (minSize && Math.max(...live.map(i => this.dup.element(i).fileSize)) < minSize) { return false; }
      if (cross && this.sameFolder(g)) { return false; }
      if (onlineOnly && live.filter(i => this.dup.isOnline(this.dup.element(i))).length < 2) { return false; }
      return true;
    });

    const sort = this.sortBy();
    const score = (g: DupGroup) => sort === 'space' ? this.groupReclaimableAny(g)
      : sort === 'members' ? this.dup.liveMembers(g).length
      : sort === 'similarity' ? this.groupSimilarity(g)
      : Math.max(...this.dup.liveMembers(g).map(i => this.dup.element(i).duration));
    return list.map(g => ({ g, sc: score(g) })).sort((x, y) => y.sc - x.sc).map(x => x.g);
  });

  /** reclaimable space ignoring the "include clips" switch (used for sorting) */
  private groupReclaimableAny(g: DupGroup): number {
    const keep = this.keeperOf(g);
    return this.dup.liveMembers(g).filter(i => i !== keep).reduce((a, i) => a + (this.dup.element(i).fileSize || 0), 0);
  }

  totalReclaimable = computed(() => {
    this.keepRule(); this.preferFolder(); this.includeClips();
    return this.visibleGroups().reduce((a, g) => a + this.groupReclaimable(g), 0);
  });

  selectedBytes = computed(() => {
    this.dup.deletedTick();
    return Array.from(this.selected()).reduce((a, i) => { const e = this.dup.element(i); return a + (e && !e.deleted ? e.fileSize : 0); }, 0);
  });

  pageGroups = computed(() => {
    const start = this.page() * PAGE_SIZE;
    return this.visibleGroups().slice(start, start + PAGE_SIZE);
  });

  pageCount = computed(() => Math.max(1, Math.ceil(this.visibleGroups().length / PAGE_SIZE)));

  setFilter(v: any): void { this.kindFilter.set(v); this.page.set(0); }
  nextPage(): void { if (this.page() + 1 < this.pageCount()) { this.page.update(p => p + 1); } }
  prevPage(): void { if (this.page() > 0) { this.page.update(p => p - 1); } }

  thumb(e: ImageElement): string {
    const a = this.appState();
    return this.filePathService.createFilePath(a.selectedOutputFolder, a.hubName, 'thumbnails', e.hash);
  }

  fullPath(e: ImageElement): string { return this.filePathService.getPathFromImageElement(e); }

  time(sec: number): string {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const mm = (h ? String(m).padStart(2, '0') : String(m));
    return (h ? h + ':' : '') + mm + ':' + String(s).padStart(2, '0');
  }

  mb(bytes: number): string {
    return bytes > 1073741824 ? (bytes / 1073741824).toFixed(2) + ' GB' : Math.round(bytes / 1048576) + ' MB';
  }

  /** Human sentence for a match inside a duplicate group */
  matchText(m: DupMatch): string {
    const a = this.dup.element(m.a), b = this.dup.element(m.b);
    if (!a || !b) { return ''; }
    const pct = Math.round(m.similarity * 100) + '% similar';
    const res = (e: ImageElement) => e.width + '×' + e.height;

    if (m.kind === 'copy') {
      const diff = (a.width !== b.width || a.height !== b.height)
        ? `different resolution (${res(a)} vs ${res(b)})` : 're-encoded / different file';
      return `Same video – ${diff}: ${a.fileName} ↔ ${b.fileName} (${pct})`;
    }
    // section: the shorter one is (most likely) a clip of the longer one
    const [shortE, longE, shortFrom, shortTo, longFrom, longTo] = a.duration <= b.duration
      ? [a, b, m.aStart, m.aEnd, m.bStart, m.bEnd] : [b, a, m.bStart, m.bEnd, m.aStart, m.aEnd];
    const covers = (m.seconds + 8) / Math.max(1, shortE.duration) >= 0.7;
    return covers
      ? `${shortE.fileName} (${this.time(shortE.duration)}) is a clip of ${longE.fileName} – matches ${this.time(longFrom)}–${this.time(longTo)} (${pct})`
      : `Shared part (~${Math.round(m.seconds)} s): ${shortE.fileName} ${this.time(shortFrom)}–${this.time(shortTo)} ↔ ${longE.fileName} ${this.time(longFrom)}–${this.time(longTo)} (${pct})`;
  }

  kindLabel(k: DupGroup['kind']): string {
    return k === 'exact' ? 'Identical files'
      : k === 'copy' ? 'Same video, different copy'
      : 'Clip / shared section';
  }

  // ---------------------------------------------------------------- thumbnails & storyboards

  thumbDone(): number {
    const p = this.dup.thumbProgress();
    return p.total ? Math.round(p.done / p.total * 100) : 0;
  }

  // ---------------------------------------------------------------- check new files

  checkResultsShown = computed(() => {
    const all = this.dup.checkResults();
    return this.onlyDuplicates() ? all.filter(r => r.status !== 'unique') : all;
  });

  checkCounts = computed(() => {
    const all = this.dup.checkResults();
    return {
      duplicate: all.filter(r => r.status === 'duplicate').length,
      possible: all.filter(r => r.status === 'possible').length,
      unique: all.filter(r => r.status === 'unique').length,
      error: all.filter(r => r.status === 'error').length,
    };
  });

  checkPercent(): number {
    const p = this.dup.checkProgress();
    return p.total ? Math.round(p.done / p.total * 100) : 0;
  }

  checkStage(): string {
    switch (this.dup.checkProgress().stage) {
      case 'preparing': return 'Loading library fingerprints';
      case 'reading': return 'Reading file';
      case 'fingerprinting': return 'Sampling frames';
      default: return 'Comparing with library';
    }
  }

  statusLabel(r: CheckResult): string {
    switch (r.status) {
      case 'duplicate': return r.matches.every(m => m.relation === 'same-file') ? 'ALREADY IN LIBRARY' : 'DUPLICATE';
      case 'possible': return 'POSSIBLE OVERLAP';
      case 'error': return 'UNREADABLE';
      default: return 'NEW – NOT IN LIBRARY';
    }
  }

  relationText(m: CheckMatch, r: CheckResult): string {
    const lib = this.dup.element(m.idx);
    if (!lib) { return ''; }
    const pct = Math.round(m.similarity * 100) + '% similar';
    switch (m.relation as CheckRelation) {
      case 'same-file': return 'This exact file is already in your library.';
      case 'identical': return 'Identical file – byte-for-byte the same content, different location or name.';
      case 'copy': {
        const diff = (r.width !== lib.width || r.height !== lib.height)
          ? `different resolution (new ${r.width}×${r.height}, library ${lib.width}×${lib.height})` : 're-encoded / different file';
        return `Same video – ${diff} (${pct}).`;
      }
      case 'part-of-existing':
        return `This file is a clip of the library video – it matches ${this.time(m.existingStart)}–${this.time(m.existingEnd)} of it (${pct}).`;
      case 'contains-existing':
        return `This file is longer and contains the library video – at ${this.time(m.newStart)}–${this.time(m.newEnd)} of the new file (${pct}).`;
      default:
        return `Shares about ${Math.round(m.seconds)} s: new ${this.time(m.newStart)}–${this.time(m.newEnd)} ↔ library ${this.time(m.existingStart)}–${this.time(m.existingEnd)} (${pct}).`;
    }
  }

  relationBadge(m: CheckMatch): string {
    switch (m.relation as CheckRelation) {
      case 'same-file': return 'already imported';
      case 'identical': return 'identical';
      case 'copy': return 'copy';
      case 'part-of-existing': return 'is a clip of';
      case 'contains-existing': return 'contains';
      default: return 'overlaps';
    }
  }

  onDragOver(ev: DragEvent): void { ev.preventDefault(); ev.stopPropagation(); this.dragging.set(true); }
  onDragLeave(ev: DragEvent): void { ev.preventDefault(); this.dragging.set(false); }

  onDrop(ev: DragEvent): void {
    ev.preventDefault(); ev.stopPropagation();
    this.dragging.set(false);
    const files = Array.from(ev.dataTransfer?.files || []);
    const paths = files.map((f: File) => (window as any).myAPI.getPathForFile(f)).filter((p: string) => !!p);
    this.dup.addDroppedPaths(paths);
  }

  shortPath(p: string): string { return p.length > 70 ? '…' + p.slice(-68) : p; }

  openFile(p: string): void { (window as any).myElectron.sendToMain('open-media-file', p); }
  revealFile(p: string): void { (window as any).myElectron.sendToMain('open-in-explorer', p); }

  /** re-check a library video against everything else, with time-shifted sampling (finds clips more reliably) */
  deepCheck(e: ImageElement): void {
    this.dup.clearCheck();
    this.dup.checkPaths.set([this.fullPath(e)]);
    this.onlyDuplicates.set(false);
    this.dup.startCheck();
  }

  stageLabel(): string {
    switch (this.dup.dupProgress().stage) {
      case 'loading': return 'Reading fingerprints';
      case 'indexing': return 'Building index';
      case 'matching': return 'Comparing videos';
      default: return 'Done';
    }
  }

  // ---------------------------------------------------------------- actions

  open(e: ImageElement): void { (window as any).myElectron.sendToMain('open-media-file', this.fullPath(e)); }
  reveal(e: ImageElement): void { (window as any).myElectron.sendToMain('open-in-explorer', this.fullPath(e)); }

  toggle(idx: number): void {
    this.selected.update(s => { const n = new Set(s); n.has(idx) ? n.delete(idx) : n.add(idx); return n; });
    this.confirmingRecycle.set(false);
  }

  selectAllButBest(g: DupGroup): void {
    const keep = this.keeperOf(g);
    this.selected.update(s => {
      const n = new Set(s);
      this.dup.liveMembers(g).forEach(i => i === keep ? n.delete(i) : n.add(i));
      return n;
    });
    this.confirmingRecycle.set(false);
  }

  autoSelectAll(): void {
    this.visibleGroups().forEach(g => { if (g.kind !== 'section' || this.includeClips()) { this.selectAllButBest(g); } });
  }

  bitrate(e: ImageElement): string { return bitrateText(e); }

  selectedElements(): ImageElement[] {
    return Array.from(this.selected()).map(i => this.dup.element(i)).filter(e => !!e && !e.deleted);
  }

  moveSelected(): void {
    const items = this.selectedElements();
    this.bulk.pickFolder('Move the selected duplicates to…', (dest) => { this.bulk.moveElements(items, dest); this.clearSelection(); });
  }

  tagSelected(): void { this.bulk.addTag('duplicate', this.selectedElements()); }

  exportSelected(): void { this.bulk.exportCsv(this.selectedElements()); }

  /** compare the kept video with the first other member of the group */
  compareGroup(g: DupGroup, otherIdx?: number): void {
    const left = this.keeperOf(g);
    const right = otherIdx !== undefined ? otherIdx : this.dup.liveMembers(g).find(i => i !== left);
    if (left === undefined || right === undefined || left < 0) { return; }
    let offset = 0;
    const m = g.matches.find(x => (x.a === left && x.b === right) || (x.a === right && x.b === left));
    if (m) { offset = m.a === left ? m.bStart - m.aStart : m.aStart - m.bStart; }
    this.library.openCompare({ kind: 'element', idx: left }, { kind: 'element', idx: right }, offset);
  }

  /** compare a new file with a library video it matched */
  compareCheck(r: CheckResult, m: CheckMatch): void {
    this.library.openCompare(
      { kind: 'file', path: r.path, name: r.fileName, duration: r.duration, width: r.width, height: r.height, size: r.size },
      { kind: 'element', idx: m.idx },
      m.existingStart - m.newStart
    );
  }

  // ---------------------------------------------------------------- media info

  mediaInfoDone(): number {
    return this.imageElementService.imageElements.filter(e => !e.deleted && e.mediaInfoChecked).length;
  }

  // ---------------------------------------------------------------- files indexed more than once

  removeExtras(g: MultiIndexGroup): void {
    const n = this.dup.removeExtraEntries(g);
    if (n) { this.bulk.message.set(`${n} extra hub entr${n === 1 ? 'y' : 'ies'} removed – the video file is untouched.`); }
  }

  removeAllExtras(): void {
    const groups = (this.dup.multiIndexReport() ? this.dup.multiIndexReport()!.groups : []).slice();
    let n = 0;
    groups.forEach((g) => { n += this.dup.removeExtraEntries(g); });
    if (n) { this.bulk.message.set(`${n} extra hub entries removed – the video files are untouched.`); }
  }

  // ---------------------------------------------------------------- opening videos / player

  choosePlayer(): void { (window as any).myElectron.sendToMain('select-default-video-player'); }
  clearPlayer(): void { const a = this.appState(); if (a) { a.preferredVideoPlayer = ''; } }
  doubleClickOn(): boolean { const b = this.settingsButtons(); return !!(b && b['doubleClickMode'] && b['doubleClickMode'].toggled); }
  toggleDoubleClick(): void { const b = this.settingsButtons(); if (b && b['doubleClickMode']) { b['doubleClickMode'].toggled = !b['doubleClickMode'].toggled; } }
  timestampOn(): boolean { const b = this.settingsButtons(); return !!(b && b['openAtTimestamp'] && b['openAtTimestamp'].toggled); }
  toggleTimestamp(): void { const b = this.settingsButtons(); if (b && b['openAtTimestamp']) { b['openAtTimestamp'].toggled = !b['openAtTimestamp'].toggled; } }

  clearSelection(): void { this.selected.set(new Set()); this.confirmingRecycle.set(false); }

  /** only files on connected drives can be recycled */
  recyclable(): number[] {
    return Array.from(this.selected()).filter(i => {
      const e = this.dup.element(i);
      return e && !e.deleted && this.dup.isOnline(e);
    });
  }

  recycleSelected(): void {
    if (!this.confirmingRecycle()) { this.confirmingRecycle.set(true); return; }
    this.recyclable().forEach(i => this.dup.recycle(this.dup.element(i)));
    this.clearSelection();
  }
}
