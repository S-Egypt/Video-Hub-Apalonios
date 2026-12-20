import { Component, computed } from '@angular/core';

import { ActivityService } from '../../services/activity.service';
import type { Task } from '../../services/activity.service';
import { DrivesService } from '../../services/drives.service';
import { DuplicatesService } from '../../services/duplicates.service';
import { BulkActionsService } from '../../services/bulk-actions.service';
import { SourceFolderService } from '../statistics/source-folder.service';

@Component({
  standalone: false,
  selector: 'app-activity',
  templateUrl: './activity.component.html',
  styleUrls: ['./activity.component.scss'],
})
export class ActivityComponent {

  constructor(
    public act: ActivityService,
    public dup: DuplicatesService,
    public bulk: BulkActionsService,
    private drives: DrivesService,
    private sourceFolderService: SourceFolderService,
  ) {}

  running = computed(() => { this.act.tasks(); return this.act.running(); });

  percent(t: Task): number { return t.total > 0 ? Math.min(100, Math.round(t.done / t.total * 100)) : 0; }

  elapsed(t: Task): string { return this.clock((this.act.now() - t.startedAt) / 1000); }

  rate(t: Task): string {
    const secs = (this.act.now() - t.startedAt) / 1000;
    if (!(secs > 2) || !(t.done > 0)) { return ''; }
    const r = t.done / secs;
    return (r >= 10 ? Math.round(r) : r.toFixed(1)) + ' / s';
  }

  eta(t: Task): string {
    const secs = (this.act.now() - t.startedAt) / 1000;
    if (!(secs > 3) || !(t.done > 0) || !(t.total > t.done)) { return ''; }
    return this.clock((t.total - t.done) / (t.done / secs));
  }

  clock(sec: number): string {
    sec = Math.max(0, Math.round(sec));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(s).padStart(2, '0');
  }

  time(ms: number): string { return new Date(ms).toTimeString().slice(0, 8); }

  duration(startedAt: number, finishedAt: number): string { return this.clock((finishedAt - startedAt) / 1000); }

  folderPath(idx: number): string {
    const f = this.sourceFolderService.selectedSourceFolder[idx];
    return f ? f.path : 'folder ' + idx;
  }

  stop(t: Task): void {
    switch (t.stop) {
      case 'thumbs': this.dup.cancelThumbs(); break;
      case 'fingerprints': this.dup.cancelIndexing(); break;
      case 'mediainfo': this.dup.cancelMediaInfo(); break;
      case 'dupsearch': this.dup.cancelSearch(); break;
      case 'check': this.dup.cancelCheck(); break;
      case 'import': (window as any).myElectron.sendToMain('cancel-current-import'); break;
    }
  }

  cleanup(idx: number): void { this.drives.cleanupMissing(idx); this.act.dismissWarning(idx); }
}
