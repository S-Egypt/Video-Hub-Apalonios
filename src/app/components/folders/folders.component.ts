import { Component, computed, input } from '@angular/core';

import { DuplicatesService } from '../../services/duplicates.service';
import { DrivesService } from '../../services/drives.service';
import { FolderExtractService } from '../../services/folder-extract.service';
import { BulkActionsService } from '../../services/bulk-actions.service';
import { ImageElementService } from '../../services/image-element.service';
import { SourceFolderService } from '../statistics/source-folder.service';
import { sizeText } from '../views/table/table-columns';
import { describeFilters } from '../../../../interfaces/folder-extract';

interface Chip { key: 'thumbnail' | 'storyboard' | 'clips' | 'fingerprint'; label: string; on: boolean; have: number | null; total: number; }

@Component({
  standalone: false,
  selector: 'app-folders',
  templateUrl: './folders.component.html',
  styleUrls: ['./folders.component.scss'],
})
export class FoldersComponent {

  readonly appState = input<any>();

  constructor(
    public fe: FolderExtractService,
    public dup: DuplicatesService,
    private drives: DrivesService,
    private bulk: BulkActionsService,
    private imageElementService: ImageElementService,
    private sourceFolderService: SourceFolderService,
  ) {
    this.fe.scanAll();
  }

  rows = computed(() => {
    this.bulk.viewRefresh();
    const scans = this.fe.scans();
    const src = this.sourceFolderService.selectedSourceFolder;

    return Object.keys(src).map(key => {
      const idx = parseInt(key, 10);
      const r = this.fe.resolved(idx);
      const scan = scans[idx];
      let videos = 0, bytes = 0;
      this.imageElementService.imageElements.forEach(e => {
        if (!e.deleted && e.inputSource === idx) { videos++; bytes += e.fileSize; }
      });
      const total = scan ? scan.total : videos;
      const chips: Chip[] = [
        { key: 'thumbnail',   label: 'Thumbnails',   on: r.aspects.thumbnail,   have: scan ? scan.have.thumbnail : null,   total },
        { key: 'storyboard',  label: 'Storyboards',  on: r.aspects.storyboard,  have: scan ? scan.have.storyboard : null,  total },
        { key: 'clips',       label: 'Clips',        on: r.aspects.clips,       have: scan ? scan.have.clips : null,       total },
        { key: 'fingerprint', label: 'Fingerprints', on: r.aspects.fingerprint, have: scan ? scan.have.fingerprint : null, total },
      ];
      const custom = !!(src[key].extract && src[key].extract!.custom && Object.keys(src[key].extract!.custom!).length);
      const ex = src[key].extract;
      const sampling = ex && ex.fingerprint && ex.sampling ? ex.sampling : null;
      return {
        filterText: describeFilters(src[key].filters),
        samplingText: sampling
          ? 'every ' + (sampling.interval >= 60 ? sampling.interval / 60 + ' min' : sampling.interval + ' s') +
            (sampling.longSamples > 0 ? ', max ' + sampling.longSamples + ' samples over ' + sampling.longMinutes + ' min' : '')
          : '',
        idx, path: src[key].path, online: !!this.sourceFolderService.sourceFolderConnected[key],
        videos, bytes, chips, custom, scanning: !!this.fe.scanning()[idx],
      };
    });
  });

  size(b: number): string { return sizeText(b); }

  chipClass(c: Chip): string {
    if (c.have === null) { return 'unknown'; }
    if (c.have >= c.total && c.total > 0) { return 'full'; }
    return c.on ? 'partial' : 'skipped';
  }

  chipText(c: Chip): string {
    const count = c.have === null ? '…' : c.have + ' / ' + c.total;
    return c.label + ': ' + count + (c.on ? '' : ' (off)');
  }

  addFolder(): void {
    this.bulk.pickFolder('Add a folder to this hub', (folder) => this.fe.openAdd(folder, false));
  }

  jobBusy(): boolean { return this.dup.thumbRunning() || this.dup.fpRunning(); }

  thumbPercent(): number {
    const p = this.dup.thumbProgress();
    return p.total ? Math.round(p.done / p.total * 100) : 0;
  }

  fpPercent(): number {
    const p = this.dup.fpProgress();
    return p.total ? Math.round(p.done / p.total * 100) : 0;
  }
}
