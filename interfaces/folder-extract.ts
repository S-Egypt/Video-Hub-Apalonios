import type { ScreenshotSettings } from './final-object.interface';

/**
 * Per-folder extraction choices (stored with every source folder inside the hub file).
 *
 *   thumbnail   - the single thumbnail picture
 *   storyboard  - the filmstrip (hover preview)
 *   clips       - the short preview clip ("snippets")
 *   fingerprint - the duplicate-detection fingerprint
 *
 * `custom` overrides the hub-wide screenshot settings for this folder only (height, number of screenshots,
 * clip height / snippets / snippet length). Missing = use the hub default.
 */
export interface FolderAspects {
  thumbnail: boolean;
  storyboard: boolean;
  clips: boolean;
  fingerprint: boolean;
}

export interface FolderExtractSettings extends FolderAspects {
  custom?: Partial<ScreenshotSettings>;
  sampling?: SamplingSettings;        // fingerprint sampling of its own; missing = the global setting
  fpVariant?: string;                 // name of the fingerprint set this folder uses ('' / missing = the main set)
}

/** the three kinds of pictures / clips ffmpeg creates (fingerprints are a separate job) */
export interface ExtractKinds {
  thumbnail: boolean;
  storyboard: boolean;
  clips: boolean;
}

export const DEFAULT_CLIP_SETTINGS = { clipSnippets: 4, clipSnippetLength: 1, clipHeight: 144 as const };

export function noKinds(): ExtractKinds { return { thumbnail: false, storyboard: false, clips: false }; }

/**
 * What applies to a folder: which aspects are on and the effective screenshot settings.
 * Old hubs (no `extract` block) behave exactly as before: thumbnail + storyboard always, clips when the hub makes
 * clips, no automatic fingerprinting.
 *
 * @param forceClips -- the caller explicitly wants clips (e.g. "extract skipped aspects now"), so make sure the
 *                      settings can actually build one even if the hub default is "no clips"
 */
export function resolveFolder(
  folder: { extract?: FolderExtractSettings } | undefined | null,
  hub: ScreenshotSettings,
  forceClips: boolean = false
): { aspects: FolderAspects, settings: ScreenshotSettings } {

  const e = folder && folder.extract;

  const aspects: FolderAspects = {
    thumbnail:   e ? e.thumbnail !== false : true,
    storyboard:  e ? e.storyboard !== false : true,
    clips:       e && e.clips !== undefined ? !!e.clips : hub.clipSnippets > 0,
    fingerprint: !!(e && e.fingerprint),
  };

  const settings: ScreenshotSettings = { ...hub, ...(e && e.custom ? e.custom : {}) } as ScreenshotSettings;

  if (aspects.clips || forceClips) {
    if (!(settings.clipSnippets > 0)) { settings.clipSnippets = DEFAULT_CLIP_SETTINGS.clipSnippets; }
    if (!(settings.clipSnippetLength > 0)) { settings.clipSnippetLength = DEFAULT_CLIP_SETTINGS.clipSnippetLength; }
    if (!settings.clipHeight) { settings.clipHeight = DEFAULT_CLIP_SETTINGS.clipHeight; }
  } else {
    settings.clipSnippets = 0; // clips excluded for this folder
  }

  return { aspects, settings };
}

/** how many screenshots a storyboard gets (same rule the import uses) */
export function screensFor(settings: ScreenshotSettings, duration: number): number {
  let total: number = settings.fixed ? settings.n : Math.ceil(duration / 60 / settings.n);
  if (total < 3) { total = 3; }
  const screenWidth: number = settings.height * (16 / 9);
  if (total * screenWidth > 65535) { total = Math.floor(65535 / screenWidth); }
  return total;
}

/** how many videos of one folder already have each kind of extracted data */
export interface FolderScan {
  inputSource: number;
  total: number;
  online: boolean;
  have: { thumbnail: number; storyboard: number; clips: number; fingerprint: number };
}

// =====================================================================================================================
//   Filters: which files of a folder are part of the hub
// =====================================================================================================================

/**
 * Filters of one source folder (stored with the folder inside the hub file).
 *   - file types:  everything / only the listed types / everything except the listed types
 *   - minimum length in seconds for the whole folder (0 = none)
 *   - a different minimum for specific types, e.g. `{ gif: 5, mp4: 120 }`  (replaces the folder minimum for that type)
 */
export interface FolderFilters {
  typeMode: 'all' | 'only' | 'except';
  types: string[];                              // lower case, without the dot
  minSeconds: number;
  minSecondsByType: { [extension: string]: number };
  minFps?: number;                              // frame rate range (0 / missing = no limit)
  maxFps?: number;
}

export function noFilters(): FolderFilters {
  return { typeMode: 'all', types: [], minSeconds: 0, minSecondsByType: {} };
}

export function extensionOf(fileName: string): string {
  const i = fileName.lastIndexOf('.');
  return i >= 0 ? fileName.slice(i + 1).toLowerCase() : '';
}

/** "mp4, .MKV;avi" -> ['mp4', 'mkv', 'avi'] */
export function parseTypeList(text: string): string[] {
  const out: string[] = [];
  (text || '').split(/[\s,;]+/).forEach((t: string) => {
    const x = t.replace(/^\./, '').trim().toLowerCase();
    if (x && !out.includes(x)) { out.push(x); }
  });
  return out;
}

export function filtersActive(f: FolderFilters | undefined | null): boolean {
  return !!f && (f.typeMode !== 'all' || f.minSeconds > 0 || Object.keys(f.minSecondsByType || {}).length > 0 ||
    (f.minFps || 0) > 0 || (f.maxFps || 0) > 0);
}

export function passesTypeFilter(fileName: string, f: FolderFilters | undefined | null): boolean {
  if (!f || f.typeMode === 'all') { return true; }
  const listed = (f.types || []).includes(extensionOf(fileName));
  return f.typeMode === 'only' ? listed : !listed;
}

/** the minimum length that applies to this file type (a type-specific value replaces the folder-wide one) */
export function minSecondsFor(extension: string, f: FolderFilters | undefined | null): number {
  if (!f) { return 0; }
  const own = f.minSecondsByType ? f.minSecondsByType[extension.toLowerCase()] : undefined;
  return own !== undefined ? own : (f.minSeconds || 0);
}

/** an unknown length (0) never excludes a file */
export function passesLength(fileName: string, duration: number, f: FolderFilters | undefined | null): boolean {
  const min = minSecondsFor(extensionOf(fileName), f);
  return !(min > 0) || !(duration > 0) || duration >= min;
}

/** an unknown frame rate (0) never excludes a file */
export function passesFps(fps: number, f: FolderFilters | undefined | null): boolean {
  if (!f || !(fps > 0)) { return true; }
  if ((f.minFps || 0) > 0 && fps < f.minFps!) { return false; }
  if ((f.maxFps || 0) > 0 && fps > f.maxFps!) { return false; }
  return true;
}

export function matchesFilters(fileName: string, duration: number, f: FolderFilters | undefined | null, fps?: number): boolean {
  return passesTypeFilter(fileName, f) && passesLength(fileName, duration, f) && (fps === undefined || passesFps(fps, f));
}

function lengthText(sec: number): string {
  return sec >= 120 && sec % 60 === 0 ? (sec / 60) + ' min' : sec + ' s';
}

export function describeFilters(f: FolderFilters | undefined | null): string {
  if (!filtersActive(f)) { return ''; }
  const parts: string[] = [];
  if (f!.typeMode === 'only') { parts.push('only ' + f!.types.join(', ')); }
  if (f!.typeMode === 'except') { parts.push('not ' + f!.types.join(', ')); }
  if (f!.minSeconds > 0) { parts.push('min ' + lengthText(f!.minSeconds)); }
  const per = Object.keys(f!.minSecondsByType || {}).map((e: string) => e + ' min ' + lengthText(f!.minSecondsByType[e]));
  if (per.length) { parts.push(per.join(', ')); }
  if ((f!.minFps || 0) > 0 && (f!.maxFps || 0) > 0) { parts.push(f!.minFps + '–' + f!.maxFps + ' fps'); }
  else if ((f!.minFps || 0) > 0) { parts.push('min ' + f!.minFps + ' fps'); }
  else if ((f!.maxFps || 0) > 0) { parts.push('max ' + f!.maxFps + ' fps'); }
  return parts.join(' · ');
}

// =====================================================================================================================
//   Fingerprint sampling
// =====================================================================================================================

/**
 * How often a video is sampled for its duplicate fingerprint.
 *   interval     - seconds between samples (normal videos)
 *   longSamples  - 0 = off. Otherwise videos longer than `longMinutes` get at most this many samples,
 *                  spread evenly over their length (10 samples on a 120 minute video = one every 12 minutes)
 */
export interface SamplingSettings {
  interval: number;
  longSamples: number;
  longMinutes: number;
}

export const SAMPLING_INTERVALS: { seconds: number, label: string }[] = [
  { seconds: 2,   label: 'every 2 s (thorough, biggest)' },
  { seconds: 5,   label: 'every 5 s (balanced)' },
  { seconds: 10,  label: 'every 10 s' },
  { seconds: 30,  label: 'every 30 s' },
  { seconds: 60,  label: 'every 60 s' },
  { seconds: 300, label: 'every 5 minutes (smallest)' },
];

export const MAX_FINGERPRINT_SAMPLES = 8000;

export interface SamplingPlan {
  interval: number;     // seconds between samples (for `adaptiveN > 0`: duration / adaptiveN)
  adaptiveN: number;    // > 0: a fixed number of samples spread over the whole video
  count: number;        // number of samples
}

/**
 * The "max samples for long videos" rule: a video longer than `longMinutes` whose normal sampling would take MORE than
 * `longSamples` samples is sampled exactly `longSamples` times, evenly spaced by its length. Shorter videos (and long
 * videos that already need fewer samples) keep the normal interval.
 */
export function planSampling(duration: number, s: SamplingSettings): SamplingPlan {
  const base = s.interval > 0 ? s.interval : 5;
  const fixedCount = Math.max(1, Math.floor((duration - 0.3 - base / 2) / base) + 1);

  if (s.longSamples >= 3 && duration > (s.longMinutes || 40) * 60 && fixedCount > s.longSamples) {
    return { interval: duration / s.longSamples, adaptiveN: s.longSamples, count: s.longSamples };
  }
  return { interval: base, adaptiveN: 0, count: Math.min(fixedCount, MAX_FINGERPRINT_SAMPLES) };
}
