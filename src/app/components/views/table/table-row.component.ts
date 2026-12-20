import { Component, computed, input, output } from '@angular/core';

import { FilePathService } from '../file-path.service';
import {
  TABLE_COLUMNS, audioText, bitrateText, dateText, sizeText, timeText
} from './table-columns';
import type { TableColumn } from './table-columns';
import type { ImageElement } from '../../../../../interfaces/final-object.interface';

@Component({
  standalone: false,
  selector: 'app-table-row',
  templateUrl: './table-row.component.html',
  styleUrls: ['./table-row.component.scss'],
})
export class TableRowComponent {

  readonly video = input.required<ImageElement>();
  readonly columns = input<string[]>([]);
  readonly darkMode = input<boolean>(false);
  readonly connected = input<boolean>(true);
  readonly folderPath = input<string>('');
  readonly hubName = input<string>('');

  readonly toggleSelect = output<MouseEvent>();
  readonly heartClick = output<void>();

  readonly cols = computed<TableColumn[]>(() =>
    TABLE_COLUMNS.filter((c: TableColumn) => this.columns().includes(c.key))
  );

  constructor(private filePathService: FilePathService) {}

  thumb(): string {
    return this.filePathService.createFilePath(this.folderPath(), this.hubName(), 'thumbnails', this.video().hash);
  }

  // formatting (kept in the template-facing class so the template stays simple)
  duration(): string { return timeText(this.video().duration); }
  resolution(): string { const v = this.video(); return v.width ? v.width + '×' + v.height : '–'; }
  size(): string { return sizeText(this.video().fileSize); }
  bitrate(): string { return bitrateText(this.video()); }
  audio(): string { return audioText(this.video()); }
  modified(): string { return dateText(this.video().mtime); }
  tags(): string { return (this.video().tags || []).join(', '); }
  folder(): string { return this.video().partialPath || '/'; }

  rating(): string {
    const s = this.video().stars as number;
    if (s === 5.5) { return '♥'; }
    if (s >= 1.5) { return '★ ' + Math.floor(s); }
    return '';
  }

  onCheck(ev: MouseEvent): void {
    ev.stopPropagation();
    this.toggleSelect.emit(ev);
  }

  onHeart(ev: MouseEvent): void {
    ev.stopPropagation();
    this.heartClick.emit();
  }
}
