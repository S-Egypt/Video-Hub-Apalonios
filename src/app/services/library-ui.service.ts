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

  compareLeft = signal<CompareSource | null>(null);
  compareRight = signal<CompareSource | null>(null);
  /** seconds: time in right video = time in left video + offset (taken from a duplicate match when known) */
  compareOffset = signal(0);

  show(tab?: LibraryTab): void {
    if (tab) { this.tab.set(tab); }
    this.open.set(true);
  }

  close(): void { this.open.set(false); }

  toggle(): void { this.open.update(v => !v); }

  openCompare(left: CompareSource, right: CompareSource, offsetSeconds: number = 0): void {
    this.compareLeft.set(left);
    this.compareRight.set(right);
    this.compareOffset.set(offsetSeconds);
    this.show('compare');
  }
}
