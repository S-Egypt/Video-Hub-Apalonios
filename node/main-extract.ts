/**
 * This file contains all the logic for extracting:
 * first thumbnail,
 * full filmstrip,
 * the preview clip
 * the clip's first thumbnail
 *
 * All functions are PURE
 *
 * Huge thank you to cal2195 for the code contribution
 * He implemented the efficient filmstrip and clip extraction!
 */

// ========================================================================================
//          Imports
// ========================================================================================

// cool method to disable all console.log statements!
// console.log('console.log disabled in main-extract.ts');
// console.log = function() {};

// const { performance } = require('perf_hooks');  // for logging time taken during debug

const fs = require('fs');
import * as path from 'path';
const spawn = require('child_process').spawn;

const ffmpegPath = require('ffmpeg-static').replace('app.asar', 'app.asar.unpacked');
const ffprobePath = require('@ffprobe-installer/ffprobe').path.replace('app.asar', 'app.asar.unpacked');
const execFile = require('child_process').execFile;

import { GLOBALS } from './main-globals';

import type { ExtractKinds } from '../interfaces/folder-extract';
import { noKinds } from '../interfaces/folder-extract';
import type { ImageElement, ScreenshotSettings } from '../interfaces/final-object.interface';


// ========================================================================================
//          FFMPEG arg generating functions
// ========================================================================================

/**
 * Generate the ffmpeg args to extract a single frame according to settings
 * @param pathToVideo
 * @param screenshotHeight
 * @param duration
 * @param savePath
 */
const extractSingleFrameArgs = (
  pathToVideo: string,
  screenshotHeight: number,
  duration: number,
  savePath: string,
): string[] => {

  const ssWidth: number = screenshotHeight * (16 / 9);

  const args: string[] = [
    '-ss', (duration / 10).toString(),
    '-i', pathToVideo,
    '-frames', '1',
    '-q:v', '2',
    '-vf', scaleAndPadString(ssWidth, screenshotHeight),
    savePath,
  ];

  return args;
};

/**
 * Take N screenshots of a particular file
 * at particular file size
 * save as particular fileHash
 * (if filmstrip not already present)
 *
 * @param pathToVideo          -- full path to the video file
 * @param duration             -- duration of clip
 * @param screenshotHeight     -- height of screenshot in pixels
 * @param numberOfScreenshots  -- number of screenshots to extract
 * @param savePath             -- full path to file name and extension
 */
const generateScreenshotStripArgs = (
  pathToVideo: string,
  duration: number,
  screenshotHeight: number,
  numberOfScreenshots: number,
  savePath: string,
): string[] => {

  let current = 0;
  const totalCount = numberOfScreenshots;
  const step: number = duration / (totalCount + 1);
  const args: string[] = [];
  let allFramesFiltered = '';
  let outputFrames = '';

  // Hardcode a specific 16:9 ratio
  const ssWidth: number = screenshotHeight * (16 / 9);

  const fancyScaleFilter: string = scaleAndPadString(ssWidth, screenshotHeight);

  // make the magic filter
  while (current < totalCount) {
    const time = (current + 1) * step; // +1 so we don't pick the 0th frame
    args.push('-ss', time.toString(), '-i', pathToVideo);
    allFramesFiltered += '[' + current + ':V]' + fancyScaleFilter + '[' + current + '];';
    outputFrames += '[' + current + ']';
    current++;
  }
  args.push(
    '-frames', '1',
    '-filter_complex', allFramesFiltered + outputFrames + 'hstack=inputs=' + totalCount,
    savePath
  );

  return args;
};

/**
 * Generate the mp4 preview clip of the video file
 * (if clip is not already present)
 *
 * @param pathToVideo   -- full path to the video file
 * @param duration      -- duration of the original video file
 * @param clipHeight    -- height of clip
 * @param clipSnippets  -- number of clip snippets to extract
 * @param snippetLength -- length in seconds of each snippet
 * @param savePath      -- full path to file name and extension
 */
const generatePreviewClipArgs = (
  pathToVideo: string,
  duration: number,
  clipHeight: number,
  clipSnippets: number,
  snippetLength: number,
  savePath: string,
  withAudio: boolean = true,
): string[] => {

  let current = 1;
  const totalCount = clipSnippets;
  const step: number = duration / (totalCount + 1);
  const args: string[] = [];
  let concat = '';

  // make the magic filter
  while (current <= totalCount) {
    const time = current * step;
    const preview_duration = snippetLength;
    args.push('-ss', time.toString(), '-t', preview_duration.toString(), '-i', pathToVideo);
    concat += '[' + (current - 1) + ':V]' + (withAudio ? '[' + (current - 1) + ':a]' : '');
    current++;
  }

  if (withAudio) {
    concat += 'concat=n=' + totalCount + ':v=1:a=1[v][a];[v]scale=-2:' + clipHeight + '[v2]';
    args.push('-filter_complex', concat, '-map', '[v2]', '-map', '[a]', savePath);
  } else {
    // videos without an audio track (very common!) can not be concatenated with `a=1`
    concat += 'concat=n=' + totalCount + ':v=1:a=0[v];[v]scale=-2:' + clipHeight + '[v2]';
    args.push('-filter_complex', concat, '-map', '[v2]', savePath);
  }
  // phfff glad that's over

  return args;
};

/**
 * Extract the first frame from the preview clip
 *
 * @param pathToClip -- full path to where the .mp4 clip is located
 * @param fileHash   -- full path to where the .jpg should be saved
 */
const extractFirstFrameArgs = (
  pathToClip: string,
  pathToThumb: string
): string[] => {

  const args: string[] = [
    '-ss', '0',
    '-i', pathToClip,
    '-frames', '1',
    '-f', 'image2',
    pathToThumb,
  ];

  return args;
};

// ========================================================================================
//          Extraction engine
// ========================================================================================

export interface ExtractResult {
  ok: boolean;            // everything that was asked for is present at the end
  thumb: boolean;
  filmstrip: boolean;
  clip: boolean;
  rewrote: ExtractKinds;  // which files were (re)written by this run
  reason?: string;
}

/**
 * Extract thumbnail, filmstrip, and possibly clip -- robustly.
 *
 * Every step:
 *   - is only "successful" if ffmpeg exited cleanly AND a non-empty file really exists
 *   - writes to a temporary name first, so a killed / crashed ffmpeg never leaves a broken file behind
 *   - has fallbacks (other seek positions, frame-by-frame filmstrip, clip without audio)
 *
 * @param currentElement     -- ImageElement to extract thumbs
 * @param videoFolderPath    -- path to base folder where videos are
 * @param screenshotFolder   -- path to folder where .jpg files will be saved
 * @param screenshotSettings -- ScreenshotSettings object
 */
export async function extractAllWithResult(
  currentElement: ImageElement,
  videoFolderPath: string,
  screenshotFolder: string,
  screenshotSettings: ScreenshotSettings,
  kinds?: ExtractKinds,       // what to create when missing (default: thumbnail + storyboard, clips if the settings make clips)
  overwrite?: ExtractKinds,   // what to re-create even if it already exists (default: nothing)
): Promise<ExtractResult> {

  const clipHeight:       number = screenshotSettings.clipHeight;
  const clipSnippets:     number = screenshotSettings.clipSnippets;      // 0 == do not extract clip
  const screenshotHeight: number = screenshotSettings.height;
  const snippetLength:    number = screenshotSettings.clipSnippetLength;

  const want: ExtractKinds = { ...(kinds || { thumbnail: true, storyboard: true, clips: clipSnippets > 0 }) };
  const over: ExtractKinds = { ...(overwrite || noKinds()) };
  if (clipSnippets <= 0) { want.clips = false; over.clips = false; }   // nothing to build a clip from

  const pathToVideo: string = path.join(videoFolderPath, currentElement.partialPath, currentElement.fileName);

  const duration:     number = currentElement.duration > 0 ? currentElement.duration : 0;
  const fileHash:     string = currentElement.hash;
  const numOfScreens: number = Math.max(2, currentElement.screens || 3);
  const sourceHeight: number = currentElement.height;

  const thumbnailSavePath: string = path.normalize(screenshotFolder + '/thumbnails/' + fileHash + '.jpg');
  const filmstripSavePath: string = path.normalize(screenshotFolder + '/filmstrips/' + fileHash + '.jpg');
  const clipSavePath:      string = path.normalize(screenshotFolder + '/clips/' +      fileHash + '.mp4');
  const clipThumbSavePath: string = path.normalize(screenshotFolder + '/clips/' +      fileHash + '.jpg');

  const result: ExtractResult = {
    ok: false, thumb: !want.thumbnail, filmstrip: !want.storyboard, clip: !want.clips,
    rewrote: noKinds(),
  };

  const maxRunTime: ExtractionDurations = setExtractionDurations(
    sourceHeight, numOfScreens, screenshotHeight, clipSnippets, snippetLength, clipHeight
  );

  try {
    // (1) the video itself
    if (!(await checkFileExists(pathToVideo))) {
      result.reason = 'video file not found (drive offline?)';
      return result;
    }

    ['thumbnails', 'filmstrips', 'clips'].forEach((d: string) => {
      try { fs.mkdirSync(path.join(screenshotFolder, d), { recursive: true }); } catch (e) { /* ignore */ }
    });

    let effectiveDuration = duration; // may be corrected below when the stored duration turns out to be wrong
    let durationChecked = false;

    // (2) single thumbnail
    if (want.thumbnail) {
      const exists = await hasContent(thumbnailSavePath);
      if (exists && !over.thumbnail) {
        result.thumb = true;
      } else {
        // written to a temporary file first: a failed overwrite leaves the old picture untouched
        const t = await extractThumbnailWithFallbacks(
          pathToVideo, screenshotHeight, duration, thumbnailSavePath, maxRunTime.thumb
        );
        result.thumb = t.ok || exists;
        result.rewrote.thumbnail = t.ok;
        if (t.firstSeekFailed) {
          // seeking to duration/10 failed => the stored duration is probably wrong (or 0). Ask ffprobe again.
          durationChecked = true;
          const real = await probeDuration(pathToVideo);
          if (real > 0) { effectiveDuration = real; }
        }
      }
      if (!result.thumb) {
        result.reason = 'could not read any frame (file corrupt or unsupported codec)';
        return result;
      }
    }

    // (3) filmstrip
    if (want.storyboard) {
      const exists = await hasContent(filmstripSavePath);
      if (exists && !over.storyboard) {
        result.filmstrip = true;
      } else {
        const strip = (d: number) => spawn_ffmpeg_and_run(
          generateScreenshotStripArgs(pathToVideo, d, screenshotHeight, numOfScreens, filmstripSavePath),
          maxRunTime.filmstrip, 'filmstrip', filmstripSavePath
        );
        let ok = await strip(effectiveDuration);
        if (!ok && !durationChecked) {
          const real = await probeDuration(pathToVideo);
          if (real > 0 && Math.abs(real - effectiveDuration) > 1) { effectiveDuration = real; ok = await strip(real); }
        }
        if (!ok) {
          const thumbForGaps = (await hasContent(thumbnailSavePath)) ? thumbnailSavePath : '';
          ok = await extractFilmstripFrameByFrame(
            pathToVideo, effectiveDuration, screenshotHeight, numOfScreens, filmstripSavePath, thumbForGaps, maxRunTime.thumb
          );
        }
        result.filmstrip = ok || exists;
        result.rewrote.storyboard = ok;
      }
      if (!result.filmstrip) {
        result.reason = 'could not build the storyboard';
        return result;
      }
    }

    // (4) preview clip (optional)
    if (want.clips) {
      const exists = await hasContent(clipSavePath);
      let madeClip = false;
      if (exists && !over.clips) {
        result.clip = true;
      } else {
        let ok = await spawn_ffmpeg_and_run(
          generatePreviewClipArgs(pathToVideo, effectiveDuration, clipHeight, clipSnippets, snippetLength, clipSavePath, true),
          maxRunTime.clip, 'clip', clipSavePath
        );
        if (!ok) { // most often: the video has no audio track
          ok = await spawn_ffmpeg_and_run(
            generatePreviewClipArgs(pathToVideo, effectiveDuration, clipHeight, clipSnippets, snippetLength, clipSavePath, false),
            maxRunTime.clip, 'clip (no audio)', clipSavePath
          );
        }
        result.clip = ok || exists;
        madeClip = ok;
        result.rewrote.clips = ok;
      }

      if (result.clip && (madeClip || !(await hasContent(clipThumbSavePath)))) {
        await spawn_ffmpeg_and_run(
          extractFirstFrameArgs(clipSavePath, clipThumbSavePath), maxRunTime.clipThumb, 'clip thumb', clipThumbSavePath
        );
      }
      if (!result.clip) { result.reason = 'could not build the preview clip'; }
    }

    result.ok = result.thumb && result.filmstrip && result.clip;
    return result;

  } catch (err) {
    result.reason = String(err && (err as any).message || err);
    return result;
  }
}

/**
 * Backwards compatible wrapper used by the import queue
 */
export function extractAll(
  currentElement: ImageElement,
  videoFolderPath: string,
  screenshotFolder: string,
  screenshotSettings: ScreenshotSettings,
  done,
  kinds?: ExtractKinds,
): void {
  extractAllWithResult(currentElement, videoFolderPath, screenshotFolder, screenshotSettings, kinds)
    .then(() => done(), () => done());
}

/**
 * Try several seek positions (and finally "no seek") until a frame comes out
 */
async function extractThumbnailWithFallbacks(
  pathToVideo: string,
  screenshotHeight: number,
  duration: number,
  savePath: string,
  maxMs: number
): Promise<{ ok: boolean, firstSeekFailed: boolean }> {

  const candidates: number[] = duration > 0
    ? [duration / 10, duration / 3, duration / 2, Math.min(1, duration / 2), 0]
    : [0, 1];
  const tried = new Set<string>();

  for (const t of candidates) {
    const key = t.toFixed(2);
    if (tried.has(key)) { continue; }
    tried.add(key);
    const args = extractSingleFrameArgs(pathToVideo, screenshotHeight, 0, savePath);
    args[1] = t.toString(); // replace the `-ss` value
    if (await spawn_ffmpeg_and_run(args, maxMs, 'thumb', savePath)) {
      return { ok: true, firstSeekFailed: tried.size > 1 };
    }
  }

  // last resort: let ffmpeg pick a representative frame among the first ones, no seeking at all
  const ssWidth = screenshotHeight * (16 / 9);
  const ok = await spawn_ffmpeg_and_run([
    '-i', pathToVideo, '-frames:v', '1', '-q:v', '2',
    '-vf', 'thumbnail=30,' + scaleAndPadString(ssWidth, screenshotHeight),
    savePath,
  ], maxMs * 2, 'thumb (last resort)', savePath);
  return { ok, firstSeekFailed: true };
}

/**
 * Container duration in seconds according to ffprobe (0 if unknown)
 */
function probeDuration(pathToVideo: string): Promise<number> {
  return new Promise((resolve) => {
    execFile(
      ffprobePath,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', pathToVideo],
      { timeout: 30000, windowsHide: true },
      (err: any, out: string) => {
        const d = parseFloat(String(out || '').trim());
        resolve(!err && isFinite(d) && d > 0 ? d : 0);
      }
    );
  });
}

/**
 * Slower but much more tolerant than the single big `hstack` command:
 * grab every frame on its own, substitute the thumbnail for any frame that can not be read,
 * then glue the frames together.
 */
async function extractFilmstripFrameByFrame(
  pathToVideo: string,
  duration: number,
  screenshotHeight: number,
  numberOfScreenshots: number,
  savePath: string,
  thumbnailPath: string,
  maxMsPerFrame: number
): Promise<boolean> {

  const step: number = duration / (numberOfScreenshots + 1);
  const ssWidth: number = screenshotHeight * (16 / 9);
  const frames: string[] = [];

  try {
    for (let i = 0; i < numberOfScreenshots; i++) {
      const framePath = savePath + '.f' + i + '.jpg';
      const target = (i + 1) * step;
      const times = [target, target * 0.9, target * 0.5, 0];
      let got = false;

      for (const t of times) {
        const ok = await spawn_ffmpeg_and_run([
          '-ss', t.toString(), '-i', pathToVideo, '-frames:v', '1', '-q:v', '2',
          '-vf', scaleAndPadString(ssWidth, screenshotHeight), framePath
        ], maxMsPerFrame, 'filmstrip frame', framePath);
        if (ok) { got = true; break; }
      }
      if (!got) {                                   // never leave a hole in the strip
        if (thumbnailPath) { fs.copyFileSync(thumbnailPath, framePath); }
        else if (frames.length) { fs.copyFileSync(frames[frames.length - 1], framePath); }
        else { return false; }
      }
      frames.push(framePath);
    }

    if (frames.length === 1) {
      fs.copyFileSync(frames[0], savePath);
      return true;
    }

    const args: string[] = [];
    let labels = '';
    frames.forEach((f: string, i: number) => { args.push('-i', f); labels += '[' + i + ':v]'; });
    args.push('-filter_complex', labels + 'hstack=inputs=' + frames.length, '-frames:v', '1', '-q:v', '3', savePath);

    return await spawn_ffmpeg_and_run(args, maxMsPerFrame * 2, 'filmstrip glue', savePath);

  } finally {
    frames.forEach((f: string) => { try { fs.unlinkSync(f); } catch (e) { /* ignore */ } });
  }
}

// ========================================================================================
//         Helper methods
// ========================================================================================

interface ExtractionDurations {
  thumb: number;
  filmstrip: number;
  clip: number;
  clipThumb: number;
}

/**
 * Set the ExtractionDurations - the maximum running time per extraction type
 * if ffmpeg takes longer, it is taken out the back and shot - killed with no mercy
 *
 * These computations are not exact, they are meant meant to give a rough timeout window
 * to prevent corrupt files from slowing down the extraction too much
 *
 * @param sourceHeight - height of the original video
 * @param numOfScreens
 * @param screenshotHeight
 * @param clipSnippets
 * @param snippetLength
 * @param clipHeight
 */
function setExtractionDurations(
  sourceHeight: number,
  numOfScreens: number,
  screenshotHeight: number,
  clipSnippets: number,
  snippetLength: number,
  clipHeight: number
): ExtractionDurations {

  // screenshot heights range from 144px to 504px
  // we'll call 144 the baseline and increase duration based on this
  // number of pixels grows ~ as square of height, so we square below
  // this means at highest resolution we multyply by 12.5 the time we wait
  const thumbHeightRatio = screenshotHeight / 144; // max 3.5 or 12.25 when squared
  const thumbHeightFactor = 1 + (thumbHeightRatio * thumbHeightRatio / 4); // square of ratio
  // not using Math.pow(n,2) because this is apparently faster https://stackoverflow.com/a/26594370/5017391

  const clipHeightRatio = clipHeight / 144; // max 3.5 or 12.25 when squared
  const clipHeightFactor = 1 + (clipHeightRatio * clipHeightRatio / 4); // square of ratio

  const sourceRatio = (sourceHeight === 0) ? 1 : (sourceHeight / 720); // 3 when source is 4k
  const sourceFactor = 1 + (sourceRatio * sourceRatio / 3); // square of ratio

  // Generous on purpose: the old, tight limits killed ffmpeg on slow drives, network shares and big HEVC / 4K files,
  // which meant those videos never got a thumbnail. Corrupt files normally fail fast, they do not hang.
  return {
    thumb:     Math.max(30000,  2500 * sourceFactor * thumbHeightFactor),
    filmstrip: Math.max(90000,  1500 * sourceFactor * thumbHeightFactor * numOfScreens),
    clip:      Math.max(120000, 1500 * sourceFactor * clipHeightFactor * clipSnippets * snippetLength),
    clipThumb: Math.max(20000,  1500 * clipHeightRatio),
  };
}

/**
 * Return promise for whether file exists
 * @param pathToFile string
 */
function checkFileExists(pathToFile: string): Promise<boolean> {
  return new Promise((resolve) => {
    fs.access(pathToFile, fs.constants.F_OK, (err: any) => resolve(!err));
  });
}

/**
 * File exists AND is not empty (an empty / half written jpg counts as missing; it is deleted)
 */
function hasContent(pathToFile: string): Promise<boolean> {
  return new Promise((resolve) => {
    fs.stat(pathToFile, (err: any, st: any) => {
      if (err) { resolve(false); return; }
      if (st.size > 0) { resolve(true); return; }
      fs.unlink(pathToFile, () => resolve(false));
    });
  });
}

/**
 * Replace original file with new file
 * use ffmpeg to convert and letterbox to fit width and height
 *
 * @param oldFile full path to thumbnail to replace
 * @param newFile full path to sounce image to use as replacement
 * @param height
 */
export function replaceThumbnailWithNewImage(
  oldFile: string,
  newFile: string,
  height: number
): Promise<boolean> {

  console.log('Resizing new image and replacing old thumbnail');

  const width: number = Math.floor(height * (16 / 9));

  const args = [
    '-y', '-i', newFile,
    '-vf', scaleAndPadString(width, height),
    oldFile,
  ];

  return spawn_ffmpeg_and_run(args, 1000, 'replacing thumbnail');
  // resizing an image file with ffmpeg should take less than 1 second
}

/**
 * Generate the correct `scale=` & `pad=` string for ffmpeg
 * @param width
 * @param height
 */
function scaleAndPadString(width: number, height: number): string {
  // sweet thanks to StackExchange!
  // https://superuser.com/questions/547296/resizing-videos-with-ffmpeg-avconv-to-fit-into-static-sized-player

  return 'scale=w=' + width + ':h=' + height + ':force_original_aspect_ratio=decrease,' +
         'pad='     + width + ':'   + height + ':(ow-iw)/2:(oh-ih)/2';

}

/**
 * Spawn ffmpeg and run the appropriate arguments.
 * Kill the process after maxRunningTime.
 *
 * Resolves `true` only when ffmpeg exited with code 0 and (if `finalOutput` is given)
 * a non-empty output file exists. The output is written to a temporary file first and renamed on success.
 *
 * @param args            args to pass into ffmpeg (the last one must be the output path when `finalOutput` is used)
 * @param maxRunningTime  maximum time to run ffmpeg
 * @param description     log for console.log
 * @param finalOutput     path of the file that must exist afterwards
 */
function spawn_ffmpeg_and_run(
  args: string[],
  maxRunningTime: number,
  description: string,
  finalOutput?: string
): Promise<boolean> {

  return new Promise((resolve) => {

    let tmpOutput: string | undefined;
    let finalArgs = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args];

    if (finalOutput) {
      const parsed = path.parse(finalOutput);
      tmpOutput = path.join(parsed.dir, parsed.name + '.tmp' + parsed.ext);
      finalArgs = [...finalArgs.slice(0, -1), tmpOutput];
      try { fs.unlinkSync(tmpOutput); } catch (e) { /* not there, fine */ }
    }

    const cleanup = () => { if (tmpOutput) { try { fs.unlinkSync(tmpOutput); } catch (e) { /* ignore */ } } };

    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) { return; }
      settled = true;
      clearTimeout(killProcessTimeout);
      resolve(ok);
    };

    let ffmpeg_process;
    try {
      ffmpeg_process = spawn(ffmpegPath, finalArgs, { windowsHide: true });
    } catch (e) {
      resolve(false);
      return;
    }

    const killProcessTimeout = setTimeout(() => {
      try { ffmpeg_process.kill(); } catch (e) { /* ignore */ }
      cleanup();
      finish(false);
    }, maxRunningTime);

    // Note from past Cal to future Cal:
    // ALWAYS READ THE DATA, EVEN IF YOU DO NOTHING WITH IT
    ffmpeg_process.stdout.on('data', data => {
      if (GLOBALS.debug) { console.log(data); }
    });
    ffmpeg_process.stderr.on('data', data => {
      if (GLOBALS.debug) { console.log('ffmpeg ' + description + ': ' + data); }
    });
    ffmpeg_process.on('error', () => { cleanup(); finish(false); });
    ffmpeg_process.on('close', (code: number) => {
      if (settled) { cleanup(); return; }
      if (code !== 0) { cleanup(); finish(false); return; }
      if (!finalOutput) { finish(true); return; }

      fs.stat(tmpOutput, (err: any, st: any) => {
        if (err || st.size === 0) { cleanup(); finish(false); return; }
        fs.rename(tmpOutput, finalOutput, (err2: any) => {
          if (err2) { cleanup(); finish(false); } else { finish(true); }
        });
      });
    });

  });

}
