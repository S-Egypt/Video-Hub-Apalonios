import { Component, signal } from '@angular/core';

import { BulkActionsService } from '../../services/bulk-actions.service';
import type { CopyPolicy } from '../../../../interfaces/duplicates.interface';

/**
 * Move / copy the selected videos - the IrfanView "Move file(s)" dialog:
 * a list of remembered destination folders (each with a Browse button), quick "Use folder nr." buttons,
 * what to do when a file with the same name already exists, and the option to create a shortcut instead
 * of copying the file.
 */
@Component({
  standalone: false,
  selector: 'app-file-ops-dialog',
  templateUrl: './file-ops-dialog.component.html',
  styleUrls: ['./file-ops-dialog.component.scss'],
})
export class FileOpsDialogComponent {

  policy = signal<CopyPolicy>('rename');
  shortcuts = signal(false);

  constructor(public bulk: BulkActionsService) {
    // the dialog remembers the policy that was used last time
    try {
      const saved = localStorage.getItem('vha-file-policy');
      if (saved === 'overwrite' || saved === 'rename' || saved === 'numbered') { this.policy.set(saved); }
    } catch (e) { /* ignore */ }
  }

  isWindows(): boolean { return navigator.platform.toLowerCase().includes('win'); }

  chosenDest(): string {
    const req = this.bulk.fileOp();
    if (!req || req.selected < 0 || req.selected >= req.dests.length) { return ''; }
    return req.dests[req.selected];
  }

  confirm(): void {
    const dest = this.chosenDest();
    if (!dest) { return; }
    this.bulk.performFileOp(dest, { policy: this.policy(), shortcuts: this.shortcuts() });
    try { localStorage.setItem('vha-file-policy', this.policy()); } catch (e) { /* ignore */ }
  }
}
