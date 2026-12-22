import { Component, NgZone, computed, effect, input, signal, untracked } from '@angular/core';

import { BulkActionsService } from '../../services/bulk-actions.service';
import { DuplicatesService } from '../../services/duplicates.service';
import { LibraryUiService } from '../../services/library-ui.service';
import type { CompareSource } from '../../services/library-ui.service';
import { FilePathService } from '../views/file-path.service';
import { bitrateMbps, dateText, sizeText, timeText } from '../views/table/table-columns';
import type { ImageElement } from '../../../../interfaces/final-object.interface';

interface CmpInfo {
  name: string; path: string; online: boolean;
  thumb: string; filmstrip: string;
  duration: number; width: number; height: number; size: number;
  bitrate: number; fps: number; audioBitrate: number; audioCodec: string; videoCodec: string; mtime: number; ext: string;
  element?: ImageElement;
}

interface CmpRow { label: string; values: string[]; better: number; }   // better = index of the best value (-1 = none)

const MAX_COMPARE = 4;
const LETTERS = ['A', 'B', 'C', 'D'];

@Component({
  standalone: false,
  selector: 'app-compare',
  templateUrl: './compare.component.html',
  styleUrls: ['./compare.component.scss'],
})
export class CompareComponent {

  readonly appState = input<any>();

  mode = signal<'side' | 'blend' | 'swipe'>('side');
  t = signal(0);
  blend = signal(50);
  swipe = signal(50);
  frames = signal<(string | null)[]>([]);
  loading = signal(false);
  confirm = signal(-1);

  /** synchronized zoom of all frames (all frames share zoom and pan) */
  zoom = signal(1);
  pan = signal({ x: 0, y: 0 });
  private dragging = false;

  private reqId = 0;
  private timer: any = null;

  sources = computed(() => this.ui.compareSources());

  infos = computed<(CmpInfo | null)[]>(() => {
    const list = this.sources();
    const out: (CmpInfo | null)[] = [];
    for (let i = 0; i < MAX_COMPARE; i++) { out.push(i < list.length ? this.info(list[i]) : null); }
    return out;
  });

  live = computed(() => this.infos().filter((i): i is CmpInfo => !!i));

  /** range of times where every video has a frame (relative to video A) */
  range = computed(() => {
    const list = this.live();
    if (!list.length) { return { min: 0, max: 0 }; }
    const offsets = this.ui.compareOffsets();
    let max = Infinity;
    list.forEach((l, i) => {
      const off = offsets[i] || 0;
      max = Math.min(max, Math.floor(l.duration - off - 1));
    });
    return { min: 0, max: Math.max(0, isFinite(max) ? max : 0) };
  });

  rows = computed<CmpRow[]>(() => {
    const list = this.live();
    if (list.length < 2) { return []; }
    const betterIdx = (raws: number[], higherIsBetter = true): number => {
      let best = -1;
      raws.forEach((v, i) => { if (v > 0 && (best === -1 || (v > raws[best]) === higherIsBetter)) { best = i; } });
      return best;
    };
    const aud = (x: CmpInfo) => x.audioCodec ? x.audioCodec + (x.audioBitrate ? ' ' + x.audioBitrate + ' kb/s' : '') : (x.element ? 'no audio / unknown' : '–');

    const rows: CmpRow[] = [
      { label: 'Resolution', values: list.map(l => l.width + '×' + l.height), better: betterIdx(list.map(l => l.width * l.height)) },
      { label: 'Duration', values: list.map(l => timeText(l.duration)), better: betterIdx(list.map(l => Math.round(l.duration))) },
      { label: 'File size', values: list.map(l => sizeText(l.size)), better: -1 },
      { label: 'Bitrate', values: list.map(l => l.bitrate ? l.bitrate.toFixed(2) + ' Mb/s' : '–'), better: betterIdx(list.map(l => l.bitrate)) },
      { label: 'Frame rate', values: list.map(l => l.fps ? l.fps + ' fps' : '–'), better: betterIdx(list.map(l => l.fps)) },
      { label: 'Video codec', values: list.map(l => l.videoCodec || '–'), better: -1 },
      { label: 'Audio', values: list.map(aud), better: betterIdx(list.map(l => l.audioBitrate)) },
      { label: 'Container', values: list.map(l => l.ext), better: -1 },
      { label: 'Modified', values: list.map(l => dateText(l.mtime) || '–'), better: -1 },
    ];
    return rows;
  });

  /** the same transform for every frame: zooming in zooms all of them together */
  frameTransform = computed(() => {
    const z = this.zoom();
    const p = this.pan();
    return `translate(${p.x}px, ${p.y}px) scale(${z})`;
  });

  constructor(
    public ui: LibraryUiService,
    public dup: DuplicatesService,
    private bulk: BulkActionsService,
    private filePathService: FilePathService,
    private zone: NgZone,
  ) {
    (window as any).myElectron.receiveFromMain('compare-frames-result', (res: { id: number, frames: (string | null)[] }) =>
      this.zone.run(() => {
        if (res.id !== this.reqId) { return; }
        this.frames.set(res.frames || []);
        this.loading.set(false);
      }));

    // new set of videos => jump to the middle of the shared range and grab frames
    effect(() => {
      this.ui.compareSources(); this.ui.compareOffsets();
      untracked(() => {
        const { min, max } = this.range();
        this.t.set(Math.round((min + max) / 2));
        this.confirm.set(-1);
        this.zoom.set(1);
        this.pan.set({ x: 0, y: 0 });
        this.frames.set([]);
        this.requestFrames(0);
      });
    });
  }

  // ---------------------------------------------------------------------------------------------------------------------

  private info(src: CompareSource): CmpInfo | null {
    if (!src) { return null; }
    if (src.kind === 'file') {
      const dot = src.name.lastIndexOf('.');
      return {
        name: src.name, path: src.path, online: true, thumb: '', filmstrip: '',
        duration: src.duration, width: src.width, height: src.height, size: src.size,
        bitrate: src.duration > 0 ? src.size * 8 / src.duration / 1e6 : 0, fps: 0, audioBitrate: 0, audioCodec: '', videoCodec: '',
        mtime: 0, ext: dot >= 0 ? src.name.slice(dot + 1).toLowerCase() : '',
      };
    }
    const e = this.dup.element(src.idx);
    if (!e) { return null; }
    const a = this.appState();
    const hub = (kind: 'thumbnails' | 'filmstrips') => a ? this.filePathService.createFilePath(a.selectedOutputFolder, a.hubName, kind, e.hash) : '';
    return {
      name: e.fileName, path: this.filePathService.getPathFromImageElement(e), online: this.dup.isOnline(e),
      thumb: hub('thumbnails'), filmstrip: hub('filmstrips'),
      duration: e.duration, width: e.width, height: e.height, size: e.fileSize,
      bitrate: bitrateMbps(e), fps: e.fps, audioBitrate: e.audioBitrate || 0, audioCodec: e.audioCodec || '', videoCodec: e.videoCodec || '',
      mtime: e.mtime, ext: e.fileName.slice(e.fileName.lastIndexOf('.') + 1).toLowerCase(), element: e,
    };
  }

  letter(i: number): string { return LETTERS[i] || String(i + 1); }

  canGrab(): boolean {
    const list = this.live();
    return list.length > 0 && list.every(l => l.online);
  }

  requestFrames(delay: number = 250): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const list = this.live();
      if (!list.length || !list.every(l => l.online)) { return; }
      this.loading.set(true);
      const id = ++this.reqId;
      const t = this.t();
      const offsets = this.ui.compareOffsets();
      (window as any).myElectron.sendToMain('compare-frames', {
        id, items: list.map((l, i) => ({ path: l.path, t: t + (offsets[i] || 0) })), height: 540,
      });
    }, delay);
  }

  onTime(v: number): void { this.t.set(+v); this.requestFrames(); }

  step(delta: number): void {
    const { min, max } = this.range();
    this.t.set(Math.min(max, Math.max(min, this.t() + delta)));
    this.requestFrames(120);
  }

  onOffset(i: number, v: number): void { this.ui.setCompareOffset(i, v); }

  time(sec: number): string { return timeText(sec); }

  offsetOf(i: number): number { return this.ui.compareOffsets()[i] || 0; }

  swap(): void {
    const list = this.sources().slice();
    if (list.length < 2) { return; }
    const offsets = this.ui.compareOffsets().slice();
    [list[0], list[1]] = [list[1], list[0]];
    const off0 = offsets[0] || 0;
    offsets[0] = offsets[1] || 0;
    offsets[1] = off0;
    this.ui.compareSources.set(list);
    this.ui.compareOffsets.set(offsets);
  }

  // ---- synchronized zoom ------------------------------------------------------------------------------------------

  zoomBy(factor: number): void {
    this.zoom.set(Math.min(6, Math.max(1, Math.round(this.zoom() * factor * 100) / 100)));
    if (this.zoom() === 1) { this.pan.set({ x: 0, y: 0 }); }
  }

  resetZoom(): void { this.zoom.set(1); this.pan.set({ x: 0, y: 0 }); }

  onWheel(ev: WheelEvent): void {
    ev.preventDefault();
    this.zoomBy(ev.deltaY < 0 ? 1.15 : 1 / 1.15);
  }

  onPointerDown(ev: PointerEvent): void {
    if (this.zoom() === 1) { return; }
    this.dragging = true;
    (ev.currentTarget as HTMLElement).setPointerCapture?.(ev.pointerId);
  }

  onPointerMove(ev: PointerEvent): void {
    if (!this.dragging) { return; }
    this.pan.update(p => ({ x: p.x + ev.movementX, y: p.y + ev.movementY }));
  }

  onPointerUp(): void { this.dragging = false; }

  // ---- actions -----------------------------------------------------------------------------------------------------

  open(i: CmpInfo | null): void { if (i) { (window as any).myElectron.sendToMain('open-media-file', i.path); } }
  reveal(i: CmpInfo | null): void { if (i) { (window as any).myElectron.sendToMain('open-in-explorer', i.path); } }

  openAll(): void {
    const list = this.live();
    if (!list.length) { return; }
    const a = this.appState();
    (window as any).myElectron.sendToMain('open-many-files', (a && a.preferredVideoPlayer) || '', list.map(l => l.path), (a && a.videoPlayerArgs) || '');
  }

  /** keep one, send the other to the Recycle Bin (only when exactly two videos are compared) */
  canRemove(i: number): boolean {
    if (this.sources().length !== 2) { return false; }
    const info = this.infos()[i];
    return !!info && !!info.element && info.online;
  }

  keep(i: number): void {
    if (!this.canRemove(i)) { return; }
    const other = i === 0 ? 1 : 0;
    if (!this.canRemove(other)) { return; }
    if (this.confirm() !== i) { this.confirm.set(i); return; }
    const victim = this.infos()[other]!;
    this.bulk.recycle([victim.element!]);
    this.bulk.message.set(`“${victim.name}” moved to the Recycle Bin.`);
    this.confirm.set(-1);
  }
}
