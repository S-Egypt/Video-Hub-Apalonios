import { Component, computed, input, output, signal } from '@angular/core';

import { BulkActionsService } from '../../services/bulk-actions.service';
import { LibraryUiService } from '../../services/library-ui.service';
import { TABLE_COLUMNS } from '../views/table/table-columns';
import type { TableColumn } from '../views/table/table-columns';

type Panel = '' | 'rating' | 'tags' | 'more';

@Component({
  standalone: false,
  selector: 'app-table-toolbar',
  templateUrl: './table-toolbar.component.html',
  styleUrls: ['./table-toolbar.component.scss'],
})
export class TableToolbarComponent {

  readonly columns = input<string[]>([]);
  readonly sortType = input<string>('default');
  readonly darkMode = input<boolean>(false);
  readonly sidebarHidden = input<boolean>(false);
  readonly appState = input<any>();

  readonly sortChange = output<string>();
  readonly columnsChange = output<string[]>();

  readonly allColumns = TABLE_COLUMNS.filter((c: TableColumn) => c.key !== 'status' || true);
  readonly cols = computed<TableColumn[]>(() => TABLE_COLUMNS.filter((c: TableColumn) => this.columns().includes(c.key)));

  panel = signal<Panel>('');
  columnMenu = signal(false);
  confirmRecycle = signal(false);
  tagInput = '';

  readonly ratings: { label: string, value: number }[] = [
    { label: 'n/a', value: 0.5 }, { label: '★ 1', value: 1.5 }, { label: '★ 2', value: 2.5 },
    { label: '★ 3', value: 3.5 }, { label: '★ 4', value: 4.5 }, { label: '★ 5', value: 5.5 },
  ];

  constructor(public bulk: BulkActionsService, private library: LibraryUiService) {}

  // ---- header -------------------------------------------------------------------------------------------------------
  sort(c: TableColumn): void {
    if (!c.sortAsc) { return; }
    this.sortChange.emit(this.sortType() === c.sortAsc ? c.sortDesc : c.sortAsc);
  }

  isSorted(c: TableColumn): boolean { return !!c.sortAsc && (this.sortType() === c.sortAsc || this.sortType() === c.sortDesc); }
  isDesc(c: TableColumn): boolean { return this.sortType() === c.sortDesc; }

  columnShown(key: string): boolean { return this.columns().includes(key); }

  toggleColumn(key: string): void {
    const next = this.columnShown(key) ? this.columns().filter(k => k !== key) : [...this.columns(), key];
    this.columnsChange.emit(TABLE_COLUMNS.filter((c: TableColumn) => next.includes(c.key)).map((c: TableColumn) => c.key));
  }

  // ---- bulk bar -----------------------------------------------------------------------------------------------------
  toggle(p: Panel): void { this.panel.update(cur => cur === p ? '' : p); this.confirmRecycle.set(false); }

  setRating(v: number): void { this.bulk.setStars(v); this.panel.set(''); }

  addTag(): void {
    this.bulk.addTag(this.tagInput);
    this.tagInput = '';
  }

  recycle(): void {
    if (!this.confirmRecycle()) { this.confirmRecycle.set(true); return; }
    const n = this.bulk.recycle();
    this.bulk.message.set(`${n} video${n === 1 ? '' : 's'} moved to the Recycle Bin.`);
    this.confirmRecycle.set(false);
    this.bulk.clear();
  }

  compare(): void {
    const sel = this.bulk.selected();
    if (sel.length === 2) {
      this.library.openCompare({ kind: 'element', idx: sel[0].index }, { kind: 'element', idx: sel[1].index }, 0);
    }
  }

  showInFolder(): void {
    const first = this.bulk.selected()[0];
    if (first) { (window as any).myElectron.sendToMain('open-in-explorer', this.bulk.fullPath(first)); }
  }
}
