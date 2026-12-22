import { Component, effect, untracked } from '@angular/core';

import { DrivesService } from '../../services/drives.service';
import { DuplicatesService } from '../../services/duplicates.service';
import { FolderExtractService } from '../../services/folder-extract.service';
import type { FolderDialogState } from '../../services/folder-extract.service';
import { LibraryUiService } from '../../services/library-ui.service';
import { SourceFolderService } from '../statistics/source-folder.service';

import { DEFAULT_CLIP_SETTINGS, SAMPLING_INTERVALS, filtersActive, parseTypeList, planSampling, resolveFolder } from '../../../../interfaces/folder-extract';
import type { ExtractKinds, FolderExtractSettings, FolderFilters, FolderScan, SamplingSettings } from '../../../../interfaces/folder-extract';
import type { ScreenshotSettings } from '../../../../interfaces/final-object.interface';

type Key = 'thumbnail' | 'storyboard' | 'clips' | 'fingerprint';

interface Form {
  thumbnail: boolean; storyboard: boolean; clips: boolean; fingerprint: boolean;
  monitor: boolean;
  customThumbs: boolean; height: number; fixed: boolean; n: number;
  customClips: boolean; clipHeight: number; clipSnippets: number; clipSnippetLength: number;
  // filters
  filtersOn: boolean; typeMode: 'all' | 'only' | 'except'; typesText: string; minValue: number; minUnit: 's' | 'min';
  minFps: number; maxFps: number;
  perType: { ext: string; value: number; unit: 's' | 'min' }[];
  // fingerprint sampling of its own
  samplingCustom: boolean; sInterval: number; sLongSamples: number; sLongMinutes: number;
  // which fingerprint copy (set) this folder uses; '' = the main set
  fpSet: string; newSetName: string;
}

interface Row {
  key: Key;
  label: string;
  have: number;
  total: number;
  missing: number;
  why: string;          // why this row is shown
  fill: boolean;        // create it for videos that do not have it
  regen: boolean;       // re-create it for videos that already have it
  canRegen: boolean;
}

const LABELS: Record<Key, string> = {
  thumbnail: 'Thumbnails', storyboard: 'Storyboards (hover filmstrip)', clips: 'Preview clips', fingerprint: 'Duplicate fingerprints',
};

@Component({
  standalone: false,
  selector: 'app-folder-dialog',
  templateUrl: './folder-dialog.component.html',
  styleUrls: ['./folder-dialog.component.scss'],
})
export class FolderDialogComponent {

  readonly heights = [144, 216, 288, 360, 432, 504];
  readonly samplingIntervals = SAMPLING_INTERVALS;

  /** second step of "Settings": what to do about the filters */
  filterInfo = { changed: false, failing: 0, remove: false, scanNow: true };
  private pendingFilters: FolderFilters | undefined = undefined;

  form: Form = this.blankForm();
  step: 1 | 2 = 1;
  rows: Row[] = [];
  loading = false;

  constructor(
    public fe: FolderExtractService,
    public dup: DuplicatesService,
    private drives: DrivesService,
    public library: LibraryUiService,
    private sourceFolderService: SourceFolderService,
  ) {
    effect(() => {
      const d = this.fe.dialog();
      untracked(() => this.init(d));
    });
  }

  // ---------------------------------------------------------------------------------------------------------------------

  private hub(): ScreenshotSettings { return this.library.hubSettings(); }

  private blankForm(): Form {
    return {
      thumbnail: true, storyboard: true, clips: false, fingerprint: false, monitor: false,
      customThumbs: false, height: 144, fixed: true, n: 5,
      customClips: false, clipHeight: 144, clipSnippets: DEFAULT_CLIP_SETTINGS.clipSnippets, clipSnippetLength: DEFAULT_CLIP_SETTINGS.clipSnippetLength,
      filtersOn: false, typeMode: 'all', typesText: '', minValue: 0, minUnit: 's', perType: [], minFps: 0, maxFps: 0,
      samplingCustom: false, sInterval: 5, sLongSamples: 0, sLongMinutes: 40,
      fpSet: '', newSetName: '',
    };
  }

  private split(sec: number): { value: number, unit: 's' | 'min' } {
    return sec >= 120 && sec % 60 === 0 ? { value: sec / 60, unit: 'min' } : { value: sec, unit: 's' };
  }

  private seconds(value: number, unit: 's' | 'min'): number {
    return Math.max(0, Math.round((+value || 0) * (unit === 'min' ? 60 : 1)));
  }

  private init(d: FolderDialogState | null): void {
    this.step = 1; this.rows = []; this.loading = false;
    this.filterInfo = { changed: false, failing: 0, remove: false, scanNow: true };
    if (!d) { return; }
    const hub = this.hub();
    const f = this.blankForm();
    f.height = hub.height; f.fixed = hub.fixed; f.n = hub.n;
    f.clipHeight = hub.clipHeight || 144;
    f.clipSnippets = hub.clipSnippets > 0 ? hub.clipSnippets : DEFAULT_CLIP_SETTINGS.clipSnippets;
    f.clipSnippetLength = hub.clipSnippetLength || DEFAULT_CLIP_SETTINGS.clipSnippetLength;
    const g = this.dup.options();
    f.sInterval = g.interval; f.sLongSamples = g.longSamples || 0; f.sLongMinutes = g.longMinutes || 40;

    if (d.mode === 'add') {
      f.clips = hub.clipSnippets > 0;                     // same as the hub does today
      f.fingerprint = this.dup.options().autoIndex;
      f.monitor = d.monitor;
    } else {
      const folder = this.sourceFolderService.selectedSourceFolder[d.idx];
      const r = resolveFolder(folder, hub);
      const custom = (folder && folder.extract && folder.extract.custom) || {};
      f.thumbnail = r.aspects.thumbnail; f.storyboard = r.aspects.storyboard;
      f.clips = r.aspects.clips; f.fingerprint = r.aspects.fingerprint;
      f.customThumbs = custom.height !== undefined || custom.fixed !== undefined || custom.n !== undefined;
      f.customClips = custom.clipHeight !== undefined || custom.clipSnippets !== undefined || custom.clipSnippetLength !== undefined;
      f.height = r.settings.height; f.fixed = r.settings.fixed; f.n = r.settings.n;
      if (r.settings.clipSnippets > 0) {
        f.clipHeight = r.settings.clipHeight; f.clipSnippets = r.settings.clipSnippets; f.clipSnippetLength = r.settings.clipSnippetLength;
      }

      const own = folder && folder.extract && folder.extract.sampling;
      if (own) { f.samplingCustom = true; f.sInterval = own.interval; f.sLongSamples = own.longSamples; f.sLongMinutes = own.longMinutes; }
      f.fpSet = (folder && folder.extract && folder.extract.fpVariant) || '';

      const flt = folder && folder.filters;
      if (filtersActive(flt)) {
        f.filtersOn = true; f.typeMode = flt!.typeMode; f.typesText = flt!.types.join(', ');
        const m = this.split(flt!.minSeconds || 0); f.minValue = m.value; f.minUnit = m.unit;
        f.perType = Object.keys(flt!.minSecondsByType || {}).map(ext => ({ ext, ...this.split(flt!.minSecondsByType[ext]) }));
        f.minFps = flt!.minFps || 0; f.maxFps = flt!.maxFps || 0;
      }
    }
    this.form = f;

    if (d.mode === 'extract') {
      this.loading = true;
      this.fe.scan(d.idx).then(scan => { this.rows = this.extractRows(scan); this.loading = false; });
    }
  }

  title(d: FolderDialogState): string {
    return d.mode === 'add' ? 'Add folder to the hub'
      : d.mode === 'edit' ? 'Folder settings'
      : 'Extract / re-extract for this folder';
  }

  folderPath(d: FolderDialogState): string {
    return d.mode === 'add' ? d.path : (this.sourceFolderService.selectedSourceFolder[d.idx] || { path: '' }).path;
  }

  hubClipsOff(): boolean { return this.hub().clipSnippets <= 0; }

  // ---------------------------------------------------------------------------------------------------------------------

  /** the choices in the form, as they are stored with the folder */
  buildExtract(): FolderExtractSettings {
    const f = this.form;
    const custom: Partial<ScreenshotSettings> = {};
    if (f.customThumbs) { custom.height = f.height as any; custom.fixed = f.fixed; custom.n = Math.max(1, +f.n || 1); }
    if (f.clips && (f.customClips || this.hubClipsOff())) {
      custom.clipHeight = f.clipHeight as any;
      custom.clipSnippets = Math.max(1, +f.clipSnippets || 1);
      custom.clipSnippetLength = Math.max(1, +f.clipSnippetLength || 1);
    }
    const out: FolderExtractSettings = {
      thumbnail: f.thumbnail, storyboard: f.storyboard, clips: f.clips, fingerprint: f.fingerprint,
    };
    if (Object.keys(custom).length) { out.custom = custom; }
    if (f.fingerprint && f.samplingCustom) {
      out.sampling = { interval: +f.sInterval, longSamples: Math.max(0, Math.floor(+f.sLongSamples || 0)), longMinutes: Math.max(1, +f.sLongMinutes || 40) };
    }
    // the fingerprint copy this folder belongs to (a new named copy is created when the videos are indexed)
    if (f.fingerprint && f.fpSet === '__new__' && f.newSetName.trim()) {
      out.fpVariant = f.newSetName.trim();
    } else if (f.fingerprint && f.fpSet && f.fpSet !== '__new__') {
      out.fpVariant = f.fpSet;
    }
    return out;
  }

  /** the filters in the form (undefined = take everything) */
  buildFilters(): FolderFilters | undefined {
    const f = this.form;
    if (!f.filtersOn) { return undefined; }
    const byType: { [ext: string]: number } = {};
    f.perType.forEach(r => {
      const ext = parseTypeList(r.ext)[0];
      if (ext) { byType[ext] = this.seconds(r.value, r.unit); }
    });
    const out: FolderFilters = {
      typeMode: f.typeMode, types: f.typeMode === 'all' ? [] : parseTypeList(f.typesText),
      minSeconds: this.seconds(f.minValue, f.minUnit), minSecondsByType: byType,
      minFps: Math.max(0, Math.round(+f.minFps || 0)), maxFps: Math.max(0, Math.round(+f.maxFps || 0)),
    };
    if (out.typeMode !== 'all' && out.types.length === 0) { out.typeMode = 'all'; }   // an empty list filters nothing
    return filtersActive(out) ? out : undefined;
  }

  addType(): void { this.form.perType.push({ ext: '', value: 60, unit: 's' }); }
  removeType(i: number): void { this.form.perType.splice(i, 1); }

  /** e.g. "a 120 minute video gets 10 samples, one every 12 minutes" */
  samplingExample(longSamples: number, longMinutes: number, interval: number): string {
    const s: SamplingSettings = { interval, longSamples: Math.floor(+longSamples || 0), longMinutes: +longMinutes || 40 };
    if (s.longSamples < 3) { return s.longSamples > 0 ? 'Use at least 3 samples.' : 'No limit: long videos are sampled with the normal interval.'; }
    const minutes = Math.round(Math.max(7200, (s.longMinutes + 20) * 60) / 60);
    const p = planSampling(minutes * 60, s);
    return p.adaptiveN > 0
      ? `Example: a ${minutes} minute video gets ${p.count} samples, one every ${Math.round(p.interval / 60 * 100) / 100} minutes.`
      : `With this interval a ${minutes} minute video needs only ${p.count} samples anyway.`;
  }

  // ---------------------------------------------------------------------------------------------------------------------
  //   add
  // ---------------------------------------------------------------------------------------------------------------------

  submitAdd(d: FolderDialogState): void {
    if (d.mode !== 'add') { return; }
    const idx = this.drives.addSource(d.path, this.form.monitor, this.buildExtract(), this.buildFilters());
    this.fe.close();
    this.fe.message.set(idx === null ? 'That folder is already part of the hub.' : '');
  }

  // ---------------------------------------------------------------------------------------------------------------------
  //   edit
  // ---------------------------------------------------------------------------------------------------------------------

  save(d: FolderDialogState): void {
    if (d.mode !== 'edit') { return; }
    const folder = this.sourceFolderService.selectedSourceFolder[d.idx];
    const next = this.buildExtract();
    const oldR = resolveFolder(folder, this.hub());
    const newR = resolveFolder({ extract: next }, this.hub());

    const o = oldR.settings, n = newR.settings;
    const thumbChanged = newR.aspects.thumbnail && o.height !== n.height;
    const storyChanged = newR.aspects.storyboard && (o.height !== n.height || o.fixed !== n.fixed || o.n !== n.n);
    const clipChanged = newR.aspects.clips && oldR.aspects.clips &&
      (o.clipHeight !== n.clipHeight || o.clipSnippets !== n.clipSnippets || o.clipSnippetLength !== n.clipSnippetLength);

    const reasons: Record<Key, string> = { thumbnail: '', storyboard: '', clips: '', fingerprint: '' };

    // filters
    const newFilters = this.buildFilters();
    const filtersChanged = JSON.stringify(folder.filters || null) !== JSON.stringify(newFilters || null);
    this.pendingFilters = newFilters;

    // fingerprint sampling / fingerprint set
    const oldSampling = this.dup.samplingFor(d.idx);
    const newSampling: SamplingSettings = next.sampling || { ...this.globalSampling() };
    const samplingChanged = newR.aspects.fingerprint && oldR.aspects.fingerprint && JSON.stringify(oldSampling) !== JSON.stringify(newSampling);
    const oldSet = (folder && folder.extract && folder.extract.fpVariant) || '';
    const setChanged = newR.aspects.fingerprint && oldR.aspects.fingerprint && (next.fpVariant || '') !== oldSet;
    (['thumbnail', 'storyboard', 'clips', 'fingerprint'] as Key[]).forEach(k => {
      if (newR.aspects[k] && !oldR.aspects[k]) { reasons[k] = 'newly switched on'; }
    });
    if (thumbChanged && !reasons.thumbnail) { reasons.thumbnail = 'picture height changed'; }
    if (storyChanged && !reasons.storyboard) { reasons.storyboard = 'size / number of screenshots changed'; }
    if (clipChanged && !reasons.clips) { reasons.clips = 'clip settings changed'; }
    if (samplingChanged && !reasons.fingerprint) { reasons.fingerprint = 'sampling changed'; }
    if (setChanged && !reasons.fingerprint) { reasons.fingerprint = 'fingerprint set changed'; }

    if (!Object.values(reasons).some(r => !!r) && !filtersChanged) {   // nothing that touches existing data
      this.fe.setExtract(d.idx, next);
      this.fe.close();
      return;
    }

    this.filterInfo = {
      changed: filtersChanged, failing: filtersChanged ? this.fe.nonMatching(d.idx, newFilters).length : 0,
      remove: false, scanNow: true,
    };

    this.loading = true;
    this.fe.scan(d.idx).then(scan => {
      this.rows = (['thumbnail', 'storyboard', 'clips', 'fingerprint'] as Key[])
        .filter(k => !!reasons[k])
        .map(k => this.makeRow(k, scan, reasons[k], reasons[k] === 'newly switched on'));
      this.loading = false;
      this.step = 2;
    });
  }

  private makeRow(k: Key, scan: FolderScan, why: string, newly: boolean): Row {
    const have = scan.have[k];
    const missing = Math.max(0, scan.total - have);
    return {
      key: k, label: LABELS[k], have, total: scan.total, missing, why,
      fill: newly && missing > 0,        // a newly switched on kind is normally wanted for the existing videos too
      regen: false,                      // overwriting is always an explicit choice
      canRegen: have > 0 && k !== 'fingerprint' && !newly,
    };
  }

  private globalSampling(): SamplingSettings {
    const o = this.dup.options();
    return { interval: o.interval, longSamples: o.longSamples || 0, longMinutes: o.longMinutes || 40 };
  }

  /** `edit`, second step: apply the choices */
  confirmEdit(d: FolderDialogState): void {
    if (d.mode !== 'edit') { return; }
    this.fe.setExtract(d.idx, this.buildExtract());

    if (this.filterInfo.changed) {
      this.fe.setFilters(d.idx, this.pendingFilters);
      if (this.filterInfo.remove) { this.fe.removeNonMatching(d.idx, this.pendingFilters); }
      if (this.filterInfo.scanNow) { this.fe.rescan(d.idx); }
    }
    this.startJob(d.idx);
    this.fe.close();
  }

  primaryLabel(): string {
    if (this.anythingChosen()) { return 'Save and extract'; }
    if (this.filterInfo.changed && (this.filterInfo.remove || this.filterInfo.scanNow)) { return 'Save and apply'; }
    return 'Save – new files only';
  }

  // ---------------------------------------------------------------------------------------------------------------------
  //   extract / re-extract
  // ---------------------------------------------------------------------------------------------------------------------

  private extractRows(scan: FolderScan): Row[] {
    const d = this.fe.dialog();
    const r = d && d.mode === 'extract' ? this.fe.resolved(d.idx) : null;
    return (['thumbnail', 'storyboard', 'clips', 'fingerprint'] as Key[]).map(k => {
      const row = this.makeRow(k, scan, r && !r.aspects[k] ? 'skipped for this folder' : '', false);
      row.fill = row.missing > 0;
      row.canRegen = row.have > 0 && k !== 'fingerprint';
      return row;
    });
  }

  runExtract(d: FolderDialogState): void {
    if (d.mode !== 'extract') { return; }
    this.startJob(d.idx);
    this.fe.close();
  }

  // ---------------------------------------------------------------------------------------------------------------------

  /** turn the ticked rows into one job: create what is missing, overwrite only what was explicitly chosen */
  private startJob(idx: number): void {
    const kinds: ExtractKinds = { thumbnail: false, storyboard: false, clips: false };
    const overwrite: ExtractKinds = { thumbnail: false, storyboard: false, clips: false };
    let fingerprints = false;

    this.rows.forEach(r => {
      if (r.key === 'fingerprint') { fingerprints = r.fill; return; }
      kinds[r.key] = r.fill || r.regen;
      overwrite[r.key] = r.regen;
    });

    const anyPictures = kinds.thumbnail || kinds.storyboard || kinds.clips;
    if (anyPictures) {
      this.fe.runJob(idx, kinds, overwrite);
      if (fingerprints) { this.fe.fingerprintAfterJob = idx; }
    } else if (fingerprints) {
      this.fe.indexFingerprints(idx);
    }
  }

  anythingChosen(): boolean { return this.rows.some(r => r.fill || r.regen); }

  overwriteCount(): number { return this.rows.filter(r => r.regen).reduce((a, r) => a + r.have, 0); }
}
