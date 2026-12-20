import { Component, computed, input, signal } from '@angular/core';

import { DrivesService } from '../../services/drives.service';
import { FolderExtractService } from '../../services/folder-extract.service';
import { ImageElementService } from '../../services/image-element.service';
import { SourceFolderService } from '../statistics/source-folder.service';
import { BulkActionsService } from '../../services/bulk-actions.service';
import { sizeText, timeText } from '../views/table/table-columns';

@Component({
  standalone: false,
  selector: 'app-drives',
  templateUrl: './drives.component.html',
  styleUrls: ['./drives.component.scss'],
})
export class DrivesComponent {

  readonly appState = input<any>();
  readonly settingsButtons = input<any>();

  excludesDraft = '';
  resyncDraft = 30;

  constructor(
    public drives: DrivesService,
    public fe: FolderExtractService,
    public sourceFolderService: SourceFolderService,
    private imageElementService: ImageElementService,
    private bulk: BulkActionsService,
  ) {
    this.excludesDraft = this.drives.excludesText();
    this.resyncDraft = this.drives.resyncMinutes();
    this.drives.refreshDrives();
  }

  sources = computed(() => {
    this.bulk.viewRefresh();
    const src = this.sourceFolderService.selectedSourceFolder;
    return Object.keys(src).map(key => {
      const idx = parseInt(key, 10);
      let videos = 0, bytes = 0;
      this.imageElementService.imageElements.forEach(e => {
        if (!e.deleted && e.inputSource === idx) { videos++; bytes += e.fileSize; }
      });
      return {
        idx, path: src[key].path, watch: !!src[key].watch,
        online: !!this.sourceFolderService.sourceFolderConnected[key], videos, bytes,
        last: this.drives.lastSync()[idx] || 0,
      };
    });
  });

  confirmingCleanup = signal<number | null>(null);

  hideOffline(): boolean { const b = this.settingsButtons(); return !!(b && b['hideOffline'] && b['hideOffline'].toggled); }

  toggleHideOffline(): void {
    const b = this.settingsButtons();
    if (b && b['hideOffline']) { b['hideOffline'].toggled = !b['hideOffline'].toggled; this.bulk.viewRefresh.update(v => v + 1); }
  }

  offlineVideos = computed(() => this.sources().filter(s => !s.online).reduce((a, s) => a + s.videos, 0));

  cleanup(idx: number): void {
    if (this.confirmingCleanup() !== idx) { this.confirmingCleanup.set(idx); return; }
    this.drives.cleanupMissing(idx);
    this.confirmingCleanup.set(null);
  }

  size(b: number): string { return b ? sizeText(b) : '–'; }

  isSource(path: string): boolean { return this.drives.sourceIndexOf(path) !== null; }

  ago(ms: number): string {
    if (!ms) { return 'no changes yet'; }
    return timeText((Date.now() - ms) / 1000) + ' ago';
  }

  saveOptions(): void { this.drives.saveOptions(this.excludesDraft, Math.max(0, +this.resyncDraft || 0)); }

  resetExcludes(): void { this.drives.resetExcludes(); this.excludesDraft = this.drives.excludesText(); }

  addFolder(): void {
    this.bulk.pickFolder('Add a folder or drive to this hub', (folder) => this.fe.openAdd(folder, true));
  }
}
