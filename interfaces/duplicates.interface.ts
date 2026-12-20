// Shared between node (main process) and Angular for the offline-index / duplicate-finder feature.

/** Minimal info about a video that node needs to fingerprint it (idx = position in Angular's `imageElements[]`) */
export interface FpJobItem {
  idx: number;
  hash: string;
  inputSource: number;
  partialPath: string;
  fileName: string;
  duration: number;       // seconds
  fileSize: number;       // bytes
  sampling?: { interval: number; longSamples: number; longMinutes: number };   // this folder's own fingerprint sampling
}

export interface FpSettings {
  interval: number;       // seconds between sampled frames (2, 5, 10, 30, 60, 300)
  workers: number;        // parallel ffmpeg processes (1 = lowest CPU / RAM)
  longSamples?: number;   // 0 / missing = off: videos longer than `longMinutes` get at most this many samples
  longMinutes?: number;   // default 40
}

export type DupSensitivity = 'strict' | 'normal' | 'loose';

export interface DupSettings {
  exact: boolean;               // identical files (same hub hash)
  copies: boolean;              // same video, different file (re-encoded / resized / re-muxed)
  sections: boolean;            // part of a video is inside another video
  sensitivity: DupSensitivity;
  minSectionSeconds: number;    // shortest shared section that counts
}

export interface FpProgress {
  done: number;
  total: number;
  skippedOffline: number;
  failed: number;
  current: string;
}

export interface DupMatch {
  a: number;              // idx of video A
  b: number;              // idx of video B
  aStart: number;         // seconds
  aEnd: number;
  bStart: number;
  bEnd: number;
  seconds: number;        // approximate shared duration
  similarity: number;     // 0..1
  kind: 'copy' | 'section';
}

export interface DupGroup {
  id: number;
  kind: 'exact' | 'copy' | 'section';
  members: number[];      // idx values
  matches: DupMatch[];
}

export interface DupProgress {
  stage: 'loading' | 'indexing' | 'matching' | 'done';
  done: number;
  total: number;
}

export interface DupSummary {
  groups: DupGroup[];
  videosConsidered: number;
  videosWithoutFingerprint: number;
  seconds: number;
}

// ------------------------------------------------------------------------------------------------
//   Check NEW files against the library
// ------------------------------------------------------------------------------------------------

export type CheckRelation =
  | 'same-file'          // this exact file is already in the library (same path)
  | 'identical'          // byte-identical content (same hub hash) somewhere else
  | 'copy'               // same video, different file (re-encode, lower resolution, other format, ...)
  | 'part-of-existing'   // the new file is a clip / section of a longer library video
  | 'contains-existing'  // the new file is longer and contains a library video
  | 'overlap';           // they share a section, neither contains the other

export interface CheckMatch {
  idx: number;                 // library video (index into imageElements)
  relation: CheckRelation;
  seconds: number;             // approximate shared duration
  similarity: number;          // 0..1 (1 for identical)
  newStart: number; newEnd: number;     // seconds inside the NEW file
  existingStart: number; existingEnd: number;   // seconds inside the library video
}

export interface CheckResult {
  path: string;
  fileName: string;
  size: number;
  duration: number;
  width: number;
  height: number;
  status: 'duplicate' | 'possible' | 'unique' | 'error';
  matches: CheckMatch[];
  note?: string;
}

export interface CheckProgress {
  done: number;
  total: number;
  current: string;
  stage: 'preparing' | 'reading' | 'fingerprinting' | 'matching';
}

export interface CheckSettings {
  sensitivity: DupSensitivity;
  minSectionSeconds: number;
}

// ------------------------------------------------------------------------------------------------
//   Thumbnail / storyboard repair
// ------------------------------------------------------------------------------------------------

export interface ThumbJobItem extends FpJobItem {
  screens: number;
  height: number;
}

export interface ThumbScan {
  total: number;
  missingThumb: number;
  missingFilmstrip: number;
  missingClip: number;
  needWork: number;          // videos with anything missing
  needWorkOffline: number;   // ... of which on a disconnected drive (cannot be fixed right now)
}

export interface ThumbProgress {
  done: number;
  total: number;
  created: number;
  offline: number;
  failed: number;
  current: string;
}

export interface ThumbFailure { idx: number; fileName: string; reason: string; }


// ------------------------------------------------------------------------------------------------
//   Media info / drives / file operations
// ------------------------------------------------------------------------------------------------

export interface MediaInfoFields {
  audioBitrate: number;      // kbps
  videoBitrate: number;      // kbps
  audioCodec: string;
  videoCodec: string;
  audioChannels: number;
}

export interface MediaInfoResult extends MediaInfoFields { idx: number; }

export interface MediaInfoProgress { done: number; total: number; offline: number; failed: number; }

export interface DriveInfo {
  path: string;              // `D:\`
  label: string;
  total: number;             // bytes (0 = unknown)
  free: number;
}

export interface MoveJob { idx: number; from: string; }
export interface MoveResult { idx: number; ok: boolean; to: string; error?: string; }

export interface CompareFramesRequest {
  id: number;
  a: { path: string, t: number };
  b: { path: string, t: number };
  height: number;
}
