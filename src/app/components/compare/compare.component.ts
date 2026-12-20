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

interface CmpRow { label: string; left: string; right: string; better: 'left' | 'right' | ''; }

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
  frames = signal<{ a: string | null, b: string | null }>({ a: null, b: null });
  loading = signal(false);
  confirm = signal<'' | 'left' | 'right'>('');

  private reqId = 0;
  private timer: any = null;

  left = computed(() => this.info(this.ui.compareLeft()));
  right = computed(() => this.info(this.ui.compareRight()));

  /** range of times in the LEFT video where both videos have a frame */
  range = computed(() => {
    const l = this.left(), r = this.right();
    if (!l || !r) { return { min: 0, max: 0 }; }
    const off = this.ui.compareOffset();
    const min = Math.max(0, -off);
    const max = Math.max(min, Math.floor(Math.min(l.duration, r.duration - off) - 1));
    return { min, max };
  });

  rows = computed<CmpRow[]>(() => {
    const l = this.left(), r = this.right();
    if (!l || !r) { return []; }
    const num = (a: number, b: number, higherIsBetter = true): 'left' | 'right' | '' =>
      a === b || !a || !b ? '' : ((a > b) === higherIsBetter ? 'left' : 'right');
    const aud = (x: CmpInfo) => x.audioCodec ? x.audioCodec + (x.audioBitrate ? ' ' + x.audioBitrate + ' kb/s' : '') : (x.element ? 'no audio / unknown' : '–');
    return [
      { label: 'Resolution', left: l.width + '×' + l.height, right: r.width + '×' + r.height, better: num(l.width * l.height, r.width * r.height) },
      { label: 'Duration', left: timeText(l.duration), right: timeText(r.duration), better: num(Math.round(l.duration), Math.round(r.duration)) },
      { label: 'File size', left: sizeText(l.size), right: sizeText(r.size), better: '' },
      { label: 'Bitrate', left: l.bitrate ? l.bitrate.toFixed(2) + ' Mb/s' : '–', right: r.bitrate ? r.bitrate.toFixed(2) + ' Mb/s' : '–', better: num(l.bitrate, r.bitrate) },
      { label: 'Frame rate', left: l.fps ? l.fps + ' fps' : '–', right: r.fps ? r.fps + ' fps' : '–', better: num(l.fps, r.fps) },
      { label: 'Video codec', left: l.videoCodec || '–', right: r.videoCodec || '–', better: '' },
      { label: 'Audio', left: aud(l), right: aud(r), better: num(l.audioBitrate, r.audioBitrate) },
      { label: 'Container', left: l.ext, right: r.ext, better: '' },
      { label: 'Modified', left: dateText(l.mtime) || '–', right: dateText(r.mtime) || '–', better: '' },
    ];
  });

  constructor(
    public ui: LibraryUiService,
    public dup: DuplicatesService,
    private bulk: BulkActionsService,
    private filePathService: FilePathService,
    private zone: NgZone,
  ) {
    (window as any).myElectron.receiveFromMain('compare-frames-result', (res: { id: number, a: string | null, b: string | null }) =>
      this.zone.run(() => {
        if (res.id !== this.reqId) { return; }
        this.frames.set({ a: res.a, b: res.b });
        this.loading.set(false);
      }));

    // new pair => jump to the middle of the shared range and grab frames
    effect(() => {
      this.ui.compareLeft(); this.ui.compareRight(); this.ui.compareOffset();
      untracked(() => {
        const { min, max } = this.range();
        this.t.set(Math.round((min + max) / 2));
        this.confirm.set('');
        this.frames.set({ a: null, b: null });
        this.requestFrames(0);
      });
    });
  }

  // ---------------------------------------------------------------------------------------------------------------------

  private info(src: CompareSource | null): CmpInfo | null {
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

  canGrab(): boolean {
    const l = this.left(), r = this.right();
    return !!l && !!r && l.online && r.online;
  }

  requestFrames(delay: number = 250): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      const l = this.left(), r = this.right();
      if (!l || !r || !l.online || !r.online) { return; }
      this.loading.set(true);
      const id = ++this.reqId;
      const t = this.t();
      (window as any).myElectron.sendToMain('compare-frames', {
        id, a: { path: l.path, t }, b: { path: r.path, t: t + this.ui.compareOffset() }, height: 540,
      });
    }, delay);
  }

  onTime(v: number): void { this.t.set(+v); this.requestFrames(); }

  step(delta: number): void {
    const { min, max } = this.range();
    this.t.set(Math.min(max, Math.max(min, this.t() + delta)));
    this.requestFrames(120);
  }

  onOffset(v: number): void { this.ui.compareOffset.set(+v || 0); }

  time(sec: number): string { return timeText(sec); }

  swap(): void {
    const l = this.ui.compareLeft(), r = this.ui.compareRight();
    this.ui.compareLeft.set(r);
    this.ui.compareRight.set(l);
    this.ui.compareOffset.set(-this.ui.compareOffset());
  }

  open(i: CmpInfo | null): void { if (i) { (window as any).myElectron.sendToMain('open-media-file', i.path); } }
  reveal(i: CmpInfo | null): void { if (i) { (window as any).myElectron.sendToMain('open-in-explorer', i.path); } }

  openBoth(): void {
    const l = this.left(), r = this.right();
    if (!l || !r) { return; }
    const a = this.appState();
    (window as any).myElectron.sendToMain('open-many-files', (a && a.preferredVideoPlayer) || '', [l.path, r.path], (a && a.videoPlayerArgs) || '');
  }

  /** keep one, send the other to the Recycle Bin (only videos that are in the library) */
  canRemove(side: 'left' | 'right'): boolean {
    const i = side === 'left' ? this.left() : this.right();
    return !!i && !!i.element && i.online;
  }

  keep(side: 'left' | 'right'): void {
    const remove = side === 'left' ? 'right' : 'left';
    if (!this.canRemove(remove)) { return; }
    if (this.confirm() !== side) { this.confirm.set(side); return; }
    const victim = (remove === 'left' ? this.left() : this.right())!;
    this.bulk.recycle([victim.element!]);
    this.bulk.message.set(`“${victim.name}” moved to the Recycle Bin.`);
    this.confirm.set('');
  }
}
