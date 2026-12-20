import type { ImageElement } from '../../../../../interfaces/final-object.interface';

export interface TableColumn {
  key: string;
  label: string;
  width: number;          // px, 0 = takes the remaining space
  sortAsc?: string;
  sortDesc?: string;
  align?: 'right' | 'center';
  tip?: string;
}

export const TABLE_COLUMNS: TableColumn[] = [
  { key: 'preview',    label: '',            width: 62 },
  { key: 'name',       label: 'Name',        width: 0,   sortAsc: 'alphabetAsc',     sortDesc: 'alphabetDesc' },
  { key: 'folder',     label: 'Folder',      width: 170, sortAsc: 'folderAsc',       sortDesc: 'folderDesc' },
  { key: 'duration',   label: 'Duration',    width: 76,  sortAsc: 'timeAsc',         sortDesc: 'timeDesc',        align: 'right' },
  { key: 'resolution', label: 'Resolution',  width: 96,  sortAsc: 'resolutionAsc',   sortDesc: 'resolutionDesc',  align: 'right' },
  { key: 'size',       label: 'Size',        width: 84,  sortAsc: 'sizeAsc',         sortDesc: 'sizeDesc',        align: 'right' },
  { key: 'bitrate',    label: 'Bitrate',     width: 84,  sortAsc: 'bitrateAsc',      sortDesc: 'bitrateDesc',     align: 'right', tip: 'Average total bitrate (Mb/s)' },
  { key: 'fps',        label: 'FPS',         width: 52,  sortAsc: 'fpsAsc',          sortDesc: 'fpsDesc',         align: 'right' },
  { key: 'audio',      label: 'Audio',       width: 112, sortAsc: 'audioBitrateAsc', sortDesc: 'audioBitrateDesc', align: 'right', tip: 'Audio codec and bitrate (kb/s)' },
  { key: 'codec',      label: 'Video codec', width: 90 },
  { key: 'stars',      label: 'Rating',      width: 76,  sortAsc: 'starAsc',         sortDesc: 'starDesc',        align: 'center' },
  { key: 'tags',       label: 'Tags',        width: 170, sortAsc: 'tagsAsc',         sortDesc: 'tagsDesc' },
  { key: 'modified',   label: 'Modified',    width: 92,  sortAsc: 'modifiedAsc',     sortDesc: 'modifiedDesc',    align: 'right' },
  { key: 'played',     label: 'Played',      width: 62,  sortAsc: 'timesPlayedAsc',  sortDesc: 'timesPlayedDesc', align: 'right' },
  { key: 'status',     label: '',            width: 62 },
];

export const DEFAULT_TABLE_COLUMNS: string[] =
  ['preview', 'name', 'folder', 'duration', 'resolution', 'size', 'bitrate', 'fps', 'audio', 'stars', 'status'];

const STORAGE_KEY = 'vha-table-columns';

export function loadTableColumns(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (Array.isArray(saved) && saved.length) {
      return TABLE_COLUMNS.filter(c => saved.includes(c.key)).map(c => c.key);
    }
  } catch (e) { /* ignore */ }
  return DEFAULT_TABLE_COLUMNS.slice();
}

export function saveTableColumns(keys: string[]): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(keys)); } catch (e) { /* ignore */ }
}

// ---- formatting helpers shared by table, duplicates and compare views ----------------------------------------------------

/** average total bitrate in Mb/s */
export function bitrateMbps(e: ImageElement): number {
  return e.duration > 0 ? e.fileSize * 8 / e.duration / 1e6 : 0;
}

export function bitrateText(e: ImageElement): string {
  const b = bitrateMbps(e);
  return b > 0 ? b.toFixed(b >= 10 ? 1 : 2) + ' Mb/s' : '–';
}

export function audioText(e: ImageElement): string {
  if (!e.mediaInfoChecked && e.audioCodec === undefined && e.audioBitrate === undefined) { return '…'; }
  if (!e.audioCodec) { return e.mediaInfoChecked ? 'no audio' : '–'; }
  return e.audioCodec + (e.audioBitrate ? ' ' + e.audioBitrate + ' kb/s' : '');
}

export function sizeText(bytes: number): string {
  if (bytes >= 1073741824) { return (bytes / 1073741824).toFixed(2) + ' GB'; }
  if (bytes >= 1048576) { return Math.round(bytes / 1048576) + ' MB'; }
  return Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

export function timeText(sec: number): string {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(s).padStart(2, '0');
}

export function dateText(ms: number): string {
  return ms ? new Date(ms).toISOString().slice(0, 10) : '';
}

/** same key for `D:\a\b.mp4`, `d:/a//b.mp4`, ... */
export function normPath(p: string): string {
  const n = (p || '').replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/$/, '');
  return /^[a-z]:/i.test(n) ? n.toLowerCase() : n;
}
