import { Injectable, signal } from '@angular/core';
import type { ScreenshotSettings } from '../../../interfaces/final-object.interface';

export type LibraryTab = 'activity' | 'duplicates' | 'compare' | 'check' | 'folders' | 'drives' | 'maintenance';

/** One side of the compare view: a video of the library, or any file on disk (e.g. a new file) */
export type CompareSource =
  | { kind: 'element'; idx: number }
  | { kind: 'file'; path: string; name: string; duration: number; width: number; height: number; size: number };

/**
 * Controls the full-screen "Library manager" window from anywhere (ribbon button, table bulk bar, results ...)
 */
@Injectable({ providedIn: 'root' })
export class LibraryUiService {

  open = signal(false);

  /** the hub-wide screenshot settings (folders use these unless they have their own) -- set by the home component */
  hubSettings = signal<ScreenshotSettings>({
    clipHeight: 144, clipSnippetLength: 1, clipSnippets: 0, fixed: true, height: 144, n: 5,
  } as ScreenshotSettings);
  tab = signal<LibraryTab>('duplicates');

  /** the videos in the compare tab (1 .. 4), the first one is the reference for the time offsets */
  compareSources = signal<CompareSource[]>([]);
  /** time in video i = time in video 0 + offsets[i] (filled in from duplicate matches) */
  compareOffsets = signal<number[]>([]);

  show(tab?: LibraryTab): void {
    if (tab) { this.tab.set(tab); }
    this.open.set(true);
  }

  close(): void { this.open.set(false); }

  toggle(): void { this.open.update(v => !v); }

  openCompare(left: CompareSource, right: CompareSource, offsetSeconds: number = 0): void {
    this.compareSources.set([left, right]);
    this.compareOffsets.set([0, offsetSeconds]);
    this.show('compare');
  }

  /** compare up to four videos at once (table view checkboxes, duplicate groups, ...) */
  openCompareMany(sources: CompareSource[]): void {
    const list = sources.filter(s => !!s).slice(0, 4);
    if (!list.length) { return; }
    this.compareSources.set(list);
    this.compareOffsets.set(list.map(() => 0));
    this.show('compare');
  }

  setCompareOffset(i: number, seconds: number): void {
    this.compareOffsets.update(list => {
      const next = list.slice();
      next[i] = +seconds || 0;
      return next;
    });
  }
}
