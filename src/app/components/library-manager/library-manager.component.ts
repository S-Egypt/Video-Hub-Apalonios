import { Component, input, output } from '@angular/core';

import { LibraryUiService } from '../../services/library-ui.service';
import { ActivityService } from '../../services/activity.service';
import type { LibraryTab } from '../../services/library-ui.service';

@Component({
  standalone: false,
  selector: 'app-library-manager',
  templateUrl: './library-manager.component.html',
  styleUrls: ['./library-manager.component.scss'],
})
export class LibraryManagerComponent {

  readonly appState = input<any>();
  readonly settingsButtons = input<any>();
  readonly darkMode = input<boolean>(false);
  readonly closeManager = output<void>();

  readonly tabs: { key: LibraryTab, label: string }[] = [
    { key: 'activity',    label: 'Progress' },
    { key: 'duplicates',  label: 'Duplicates' },
    { key: 'compare',     label: 'Compare' },
    { key: 'check',       label: 'Check new files' },
    { key: 'folders',     label: 'Folders & extraction' },
    { key: 'drives',      label: 'Drives & monitoring' },
    { key: 'maintenance', label: 'Maintenance & player' },
  ];

  constructor(public ui: LibraryUiService, public act: ActivityService) {}

  label(t: { key: string, label: string }): string {
    const n = t.key === 'activity' ? this.act.runningCount() : 0;
    return n ? t.label + ' (' + n + ')' : t.label;
  }
}
