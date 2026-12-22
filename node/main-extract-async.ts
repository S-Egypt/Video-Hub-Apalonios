// async & chokidar Code written by Cal2195
// Was originally added to `main-extract.ts` but was moved here for clarity

const { powerSaveBlocker } = require('electron');
const async = require('async');
const chokidar = require('chokidar');
import * as path from 'path';
import type { FSWatcher } from 'chokidar'; // probably the correct type for chokidar.watch() object
const fs = require('fs');
import { fdir } from 'fdir';

import { GLOBALS } from './main-globals';
import { resolveFolder, filtersActive, passesTypeFilter, minSecondsFor, extensionOf } from '../interfaces/folder-extract';
import { passesProbeFilters } from './main-filters';
import type { ExtractKinds, FolderExtractSettings, FolderFilters } from '../interfaces/folder-extract';

import type { ImageElement, ImageElementPlus } from '../interfaces/final-object.interface';
import { acceptableFiles } from './main-filenames';
import { extractAll } from './main-extract';
import { sendCurrentProgress, insertTemporaryFieldsSingle, extractMetadataAsync, cleanUpFileName, hashFileAsync } from './main-support';

export interface TempMetadataQueueObject {
  fullPath: string;
  inputSource: number;
  name: string;
  partialPath: string;
}

// ONLY FOR LOGGING
const { performance } = require('perf_hooks');

// =====================================================================================================================
// The three queues will be `QueueObject` - https://caolan.github.io/async/v3/docs.html#QueueObject

// meta queue
let metadataQueue;      // QueueObject - accepts a `.push(TempMetadataQueueObject)`
let metaDone = 0;
let metaExtractionStartTime = 0;

// thumb queue
let thumbQueue;         // QueueObject
let thumbsDone = 0;
let thumbExtractionStartTime = 0;

// delete queue
let deleteThumbQueue;   // QueueObject
let numberOfThumbsDeleted = 0;

// =====================================================================================================================

// Create maps where the value = 1 always.
// It is faster to check if key exists than searching through an array.
let alreadyInAngular: Map<string, 1> = new Map(); // full paths to videos we have metadata for in Angular

// These two are together:
const watcherMap:       Map<number, FSWatcher> = new Map();
let allFoundFilesMap: Map<number, Map<string, 1>> = new Map();

// ---- moved files: what the hub already knows, by file hash (hash = size + 3 samples of the content)
interface KnownEntry { inputSource: number; partialPath: string; fileName: string; }
let knownByHash: Map<string, KnownEntry[]> = new Map();
const skipLink: Set<string> = new Set();                       // files Angular asked to import as new anyway

// ---- scans: which are running / who waits for one to end (start-up scans run one folder at a time)
const activeScans: Set<number> = new Set();
const scanWaiters: Map<number, (() => void)[]> = new Map();
let startupGeneration = 0;                                       // a new hub cancels the start-up of the old one

function notifyScanEnded(inputSource: number): void {
  activeScans.delete(inputSource);
  const waiting = scanWaiters.get(inputSource) || [];
  scanWaiters.delete(inputSource);
  waiting.forEach((resolve: () => void) => resolve());
}

function waitForScanEnd(inputSource: number, maxMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, maxMs);
    const list = scanWaiters.get(inputSource) || [];
    list.push(() => { clearTimeout(timer); resolve(); });
    scanWaiters.set(inputSource, list);
  });
}

function registerKnown(hash: string, inputSource: number, partialPath: string, fileName: string): void {
  if (!hash) { return; }
  const list = knownByHash.get(hash);
  const entry: KnownEntry = { inputSource, partialPath, fileName };
  if (list) { list.push(entry); } else { knownByHash.set(hash, [entry]); }
}
// both these numbers     ^^^^^^ match up - they refer to the same `inputSource`

// =====================================================================================================================

// Miscellaneous
let preventSleepIds: number[] = []; // prevent and allow sleep

// the user paused the running import (Progress tab); queues stay paused until resumed
let importPaused = false;

/** pause the import: the file that is being read right now finishes, nothing new starts */
export function pauseImport(): void {
  importPaused = true;
  if (metadataQueue) { metadataQueue.pause(); }
  if (thumbQueue) { thumbQueue.pause(); }
}

export function resumeImport(): void {
  importPaused = false;
  if (metadataQueue) { metadataQueue.resume(); }
  // thumbnails normally wait until every video's details were read
  if (thumbQueue && (!metadataQueue || metadataQueue.idle())) { thumbQueue.resume(); }
}

function resumeMetadataQueue(): void { if (metadataQueue && !importPaused) { metadataQueue.resume(); } }
function resumeThumbQueue(): void { if (thumbQueue && !importPaused) { thumbQueue.resume(); } }

// =====================================================================================================================

resetAllQueues();

/**
 * Reset all three queues:
 *  - Meta queue
 *  - Thumb queue
 *  - Delet queue
 */
export function resetAllQueues(): void {

  importPaused = false;
  allowSleep();

  // kill all previeous
  if (thumbQueue && typeof thumbQueue.kill === 'function') {
    thumbQueue.kill();
  }
  if (metadataQueue && typeof metadataQueue.kill === 'function') {
    metadataQueue.kill();
  }
  if (deleteThumbQueue && typeof deleteThumbQueue.kill === 'function') {
    deleteThumbQueue.kill();
  }

  // Meta queue ========================================================================================================
  metaDone = 0;
  metaExtractionStartTime = 0;

  metadataQueue = async.queue(metadataQueueRunner, 1); // 1 is the number of parallel worker functions
                                                       // ^--- experiment with numbers to see what is fastest (try 8)

  metadataQueue.drain(() => {

    resumeThumbQueue();

    logPerformance('META QUEUE took ', metaExtractionStartTime);
  });

  // Thumbs queue ======================================================================================================
  thumbsDone = 0;
  thumbExtractionStartTime = 0;

  thumbQueue = async.queue(thumbQueueRunner, 1); // 1 is the number of threads

  thumbQueue.drain(() => {

    logPerformance('THUMB QUEUE took ', thumbExtractionStartTime);

    thumbsDone = 0;
    sendCurrentProgress(1, 1, 'done');
    console.log('thumbnail extraction complete!');
    allowSleep();
  });

  // Delete queue ======================================================================================================
  deleteThumbQueue = async.queue(deleteThumbQueueRunner, 1);

  deleteThumbQueue.drain(() => {
    console.log('all screenshots now deleted');
    GLOBALS.angularApp.sender.send('number-of-screenshots-deleted', numberOfThumbsDeleted);
  });
}

/**
 * Extraction queue runner
 * Runs for every element in the `thumbQueue`
 * @param element -- ImageElement to extract screenshots for
 * @param done    -- callback to indicate the current extraction finished
 */
function thumbQueueRunner(element: ImageElement, done): void {
  const screenshotOutputFolder: string = path.join(GLOBALS.selectedOutputFolder, 'vha-' + GLOBALS.hubName);
  const folder = GLOBALS.selectedSourceFolders[element.inputSource];

  // every source folder can have its own aspects (thumbnail / storyboard / clips) and settings
  const { aspects, settings } = resolveFolder(folder, GLOBALS.screenshotSettings);
  const kinds: ExtractKinds = {
    thumbnail: aspects.thumbnail,
    storyboard: aspects.storyboard,
    clips: aspects.clips && settings.clipSnippets > 0,
  };

  if (!folder || (!kinds.thumbnail && !kinds.storyboard && !kinds.clips)) { done(); return; } // nothing wanted here

  hasAllThumbs(element.hash, screenshotOutputFolder, kinds)
    .then(() => {
      done();
    })
    .catch(() => {
      sendCurrentProgress( // TODO check whether sending data off by 1
        thumbsDone,
        thumbsDone + thumbQueue.length() + 1,
        'importingScreenshots',
        element.fileName
      );
      thumbsDone++;

      extractAll(
        element,
        folder.path,
        screenshotOutputFolder,
        settings,
        done,
        kinds
      );
    });
}

/**
 * Send element back to Angular; if any screenshots missing, queue it for extraction
 * @param imageElement
 */
function sendNewVideoMetadata(imageElement: ImageElementPlus): void {

  alreadyInAngular.set(imageElement.fullPath, 1);
  registerKnown(imageElement.hash, imageElement.inputSource, imageElement.partialPath, imageElement.fileName);

  delete imageElement.fullPath; // downgrade to `ImageElement` from `ImageElementPlus`

  const elementForAngular = insertTemporaryFieldsSingle(imageElement);
  GLOBALS.angularApp.sender.send('new-video-meta', elementForAngular);

  if (thumbExtractionStartTime === 0) {
    thumbExtractionStartTime = performance.now();
  }

  thumbQueue.push(imageElement);
}

/**
 * Create empty element, extract and update metadata, send over to Angular
 * @param fileInfo - various stat metadata about the file
 * @param done
 */
export function metadataQueueRunner(file: TempMetadataQueueObject, done): void {

  if (metaExtractionStartTime === 0) {
    metaExtractionStartTime = performance.now();
  }

  if (GLOBALS.demo && alreadyInAngular.size >= 50) {
    console.log(' - DEMO LIMIT REACHED - CANCELING SCAN !!!');
    sendCurrentProgress(50, 50, 'done');
    metadataQueue.kill();
    resumeThumbQueue();
    return;
  }

  sendCurrentProgress(metaDone, metaDone + metadataQueue.length() + 1, 'importingMeta', file.name);
  metaDone++;

  const importFile = () => {
    extractMetadataAsync(file.fullPath, resolveFolder(GLOBALS.selectedSourceFolders[file.inputSource], GLOBALS.screenshotSettings).settings)
      .then((imageElement: ImageElementPlus) => {
        imageElement.cleanName = cleanUpFileName(file.name);
        imageElement.fileName = file.name;
        imageElement.fullPath = file.fullPath; // insert this converting `ImageElement` to `ImageElementPlus`
        imageElement.inputSource = file.inputSource;
        imageElement.partialPath = file.partialPath;
        sendNewVideoMetadata(imageElement);
        done();
      }, () => {
        done(); // error, just continue
      });
  };

  // a file that was only MOVED (or renamed) keeps everything that was extracted for it: no ffprobe, no thumbnails, no new entry
  const proceed = () => {
    tryLinkMovedFile(file).then((linked: boolean) => linked ? done() : importFile(), () => importFile());
  };

  // the folder's own filters (file types, minimum length)
  const filters: FolderFilters | undefined = (GLOBALS.selectedSourceFolders[file.inputSource] || {} as any).filters;
  const rejected = () => {
    alreadyInAngular.delete(file.fullPath); // not part of the hub: if the filter is loosened later it must be importable
    done();
  };

  if (!filtersActive(filters)) { proceed(); return; }
  if (!passesTypeFilter(file.name, filters)) { rejected(); return; }

  // length and frame rate are only known after reading the file
  const minSeconds = minSecondsFor(extensionOf(file.name), filters);
  const fpsRule = ((filters as FolderFilters).minFps || 0) > 0 || ((filters as FolderFilters).maxFps || 0) > 0;
  if (minSeconds > 0 || fpsRule) {
    passesProbeFilters(file.fullPath, minSeconds, filters as FolderFilters).then((ok: boolean) => ok ? proceed() : rejected(), () => proceed());
    return;
  }
  proceed();
}

/**
 * Use `fdir` to quickly generate file list and add it to `metadataQueue`
 * @param inputDir    -- full path to the input folder
 * @param inputSource -- the number corresponding to the `inputSource` in ImageElement -- must be set!
 */
function superFastSystemScan(inputDir: string, inputSource: number): void {

  GLOBALS.angularApp.sender.send('started-watching-this-dir', inputSource);

  metadataQueue.pause();
  thumbQueue.pause();

  allFoundFilesMap.set(inputSource, new Map()); // every scan starts from scratch, so removed files are noticed
  activeScans.add(inputSource);

  const crawler = new fdir()
    .exclude((dir: string) => dir.startsWith('vha-') || isExcludedDir(dir, inputDir)) // `dir` is the folder name, not full path
    .withFullPaths()
    .crawl(inputDir);

  const t0 = performance.now(); // LOGGING

  crawler.withPromise().then((files: string[]) => {

    // LOGGING =====================================================================================
    logPerformance('scan took ', t0);
    console.log('Found ', files.length, ' files in given directory');
    // =============================================================================================

    const allAcceptableFiles: string[] = [...acceptableFiles, ...GLOBALS.additionalExtensions];

    files.forEach((fullPath: string) => {

      const parsed = path.parse(fullPath);

      if (!allAcceptableFiles.includes(parsed.ext.substr(1).toLowerCase())) {
        return;
      }

      if (!allFoundFilesMap.has(inputSource)) {
        allFoundFilesMap.set(inputSource, new Map());
      }
      allFoundFilesMap.get(inputSource).set(fullPath, 1);

      if (alreadyInAngular.has(fullPath)) {
        return;
      }

      // file types excluded by this folder's filter are not imported (but still count as "found": nothing is removed)
      const folderFilters = (GLOBALS.selectedSourceFolders[inputSource] || {} as any).filters;
      if (!passesTypeFilter(parsed.base, folderFilters)) {
        return;
      }

      const partial: string = path.relative(inputDir, parsed.dir).replace(/\\/g, '/');

      const newItem: TempMetadataQueueObject = {
        fullPath: fullPath,
        inputSource: inputSource,
        name: parsed.base,
        partialPath: '/' + partial,
      };

      metadataQueue.push(newItem);

    });

    // The hub removes every video that this list does not contain. A list that is incomplete (the drive was unplugged
    // or went to sleep while it was being read) would wipe videos that are perfectly fine -- see `finishScan`.
    finishScan(inputDir, inputSource, files.length).then(() => { lastScanTime.set(inputSource, Date.now()); });

    resumeMetadataQueue();

  });

}

/**
 * Create a new `chokidar` watcher for a particular directory
 * @param inputDir    -- full path to input folder
 * @param inputSource -- the number corresponding to the `inputSource` in ImageElement -- must be set!
 * @param persistent  -- whether to continue watching after the initial scan
 */
export function startFileSystemWatching(inputDir: string, inputSource: number, persistent: boolean): void {

  // only run `chokidar` if `persistent`
  if (!persistent) {
    superFastSystemScan(inputDir, inputSource);
    return;
  }

  // whole drives: native recursive watcher instead of chokidar (chokidar keeps a watcher per folder => RAM / handles)
  if (isDriveRoot(inputDir)) {
    startLightWatcher(inputDir, inputSource);
    return;
  }

  const t0 = performance.now();

  console.log('================================================================');
  console.log('SHOULD ONLY RUN ON PERSISTENT SCAN !!!');

  console.log('starting watcher ', inputSource, typeof(inputSource), inputDir);

  GLOBALS.angularApp.sender.send('started-watching-this-dir', inputSource);

  // WARNING - there are other ways to have a network address that are not accounted here !!!
  const isNetworkAddress: boolean =    inputDir.startsWith('//')
                                    || inputDir.startsWith('\\\\');

  const watcherConfig = {
    cwd: inputDir,
    disableGlobbing: true,
    ignored: 'vha-*', // WARNING - dangerously ignores any path that includes `vha-` anywhere!!!
    persistent: true, // NOTE: if `!persistent` we use `superFastSystemScan()` instead !!!
    usePolling: isNetworkAddress ? true : false,
  };

  const watcher: FSWatcher = chokidar.watch(inputDir, watcherConfig);

  const allAcceptableFiles: string[] = [...acceptableFiles, ...GLOBALS.additionalExtensions];

  metadataQueue.pause();
  thumbQueue.pause();

  watcher
    .on('add', (filePath: string) => {

      const ext = filePath.substring(filePath.lastIndexOf('.') + 1).toLowerCase();

      if (!allAcceptableFiles.includes(ext)) {
        return;
      }

      const subPath = ('/' + filePath.replace(/\\/g, '/')).replace('//', '/');
      const partialPath = subPath.substring(0, subPath.lastIndexOf('/'));
      const fileName = subPath.substring(subPath.lastIndexOf('/') + 1);
      const fullPath = path.join(inputDir, partialPath, fileName);

      if (!allFoundFilesMap.has(inputSource)) {
        allFoundFilesMap.set(inputSource, new Map());
      }
      allFoundFilesMap.get(inputSource).set(fullPath, 1);

      if (alreadyInAngular.has(fullPath)) {
        return;
      }

      const newItem: TempMetadataQueueObject = {
        fullPath: fullPath,
        inputSource: inputSource,
        name: fileName,
        partialPath: partialPath,
      };

      metadataQueue.push(newItem);
    })
    .on('unlink', async (partialFilePath: string) => {    // note: this happens even when file is renamed!
      if (!(await rootAliveAsync(inputDir))) { return; } // drive was unplugged: the files are not deleted, they are offline
      console.log(' !!! FILE DELETED, updating Angular:', partialFilePath);
      GLOBALS.angularApp.sender.send('single-file-deleted', inputSource, partialFilePath);
      // remove element from `alreadyInAngular`
      const basePath: string = GLOBALS.selectedSourceFolders[inputSource].path;
      alreadyInAngular.delete(path.join(basePath, partialFilePath));
      // note: there is no need to watch for `unlinkDir` since `unlink` fires for every file anyway!
    })
    .on('ready', () => {
      console.log('Finished scanning', inputSource);

      resumeMetadataQueue();

      GLOBALS.angularApp.sender.send('all-files-found-in-dir', inputSource, allFoundFilesMap.get(inputSource));
      notifyScanEnded(inputSource);

      if (persistent) {
        console.log('^^^^^^^^ - CONTINUING to watch this directory!');
      } else {
        console.log('^^^^^^^^ - stopping watching this directory');
        watcher.close();  // chokidar seems to disregard `persistent` when `fsevents` is not enabled
      }

      logPerformance('Chokidar took ', t0);
    });

  watcherMap.set(inputSource, watcher);
}

/**
 * Close out all the wathers
 * reset the alreadyInAngular
 * @param finalArray
 */
export function resetWatchers(finalArray: ImageElement[]): void {

  // close every old watcher
  Array.from(watcherMap.keys()).forEach((key: number) => {
    closeWatcher(key);
  });

  alreadyInAngular = new Map();

  allFoundFilesMap = new Map();

  knownByHash = new Map();
  activeScans.clear();
  startupGeneration++;

  finalArray.forEach((element: ImageElement) => {
    registerKnown(element.hash, element.inputSource, element.partialPath, element.fileName);
    const fullPath: string = path.join(
      GLOBALS.selectedSourceFolders[element.inputSource].path,
      element.partialPath,
      element.fileName
    );

    alreadyInAngular.set(fullPath, 1);
  });
}

/**
 * Close the old watcher
 * happens when opening a new hub (or user toggles the `watch` near folder)
 * @param inputSource
 */
export function closeWatcher(inputSource: number): void {
  console.log('stop watching', inputSource);
  closeLightWatcher(inputSource);
  if (watcherMap.has(inputSource)) {
    console.log('closing ', inputSource);
    watcherMap.get(inputSource).close().then(() => {
      console.log(inputSource, ' closed!');
      // do nothing
    });
  }
}

/**
 * Start old watcher
 * happens when user toggles the `watch` near folder
 * @param inputSource
 * @param folderPath
 */
export function startWatcher(
  inputSource: number, folderPath: string, persistent: boolean, extract?: FolderExtractSettings, filters?: FolderFilters
): void {
  console.log('start watching !!!!', inputSource, typeof(inputSource), folderPath, persistent);

  const previous = GLOBALS.selectedSourceFolders[inputSource];
  GLOBALS.selectedSourceFolders[inputSource] = {
    path: folderPath,
    watch: persistent,
    extract: extract !== undefined ? extract : (previous ? previous.extract : undefined),  // keep the folder's choices
    filters: filters !== undefined ? filters : (previous ? previous.filters : undefined),
  };

  preventSleep();
  startFileSystemWatching(folderPath, inputSource, persistent);
}

/**
 * Check if thumbnail, flimstrip, and clip is present
 * return boolean
 * @param fileHash           - unique identifier of the file
 * @param screenshotFolder   - path to where thumbnails are
 * @param shouldExtractClips - whether or not to extract clips
 */
function hasAllThumbs(
  fileHash: string,
  screenshotFolder: string,
  kinds: ExtractKinds
): Promise<boolean> {
  return new Promise((resolve, reject) => {

    const thumb: string =     path.join(screenshotFolder, '/thumbnails/', fileHash + '.jpg');
    const filmstrip: string = path.join(screenshotFolder, '/filmstrips/', fileHash + '.jpg');
    const clip: string =      path.join(screenshotFolder, '/clips/',      fileHash + '.mp4');
    const clipThumb: string = path.join(screenshotFolder, '/clips/',      fileHash + '.jpg');

    // must exist AND have content (zero-byte files from interrupted runs count as missing)
    const notEmpty = (f: string) => fs.promises.stat(f).then((st) => {
      if (st.size === 0) { throw new Error('empty file'); }
      return 'ok';
    });

    // only what this folder wants counts as "missing"
    Promise.all([
      kinds.thumbnail  ? notEmpty(thumb)     : 'ok',
      kinds.storyboard ? notEmpty(filmstrip) : 'ok',
      kinds.clips      ? notEmpty(clip)      : 'ok',
      kinds.clips      ? notEmpty(clipThumb) : 'ok'
    ])
      .then(() => {
        resolve(true);
      })
      .catch(() => {
        reject();
      });
  });
}

/**
 * Send all `imageElements` to the `thumbQueue`
 * @param fullArray          - ImageElement array
 */
export function extractAnyMissingThumbs(fullArray: ImageElement[]): void {
  preventSleep();
  fullArray.forEach((element: ImageElement) => {
    thumbQueue.push(element);
  });
}

/**
 * !!! WARNING !!! THIS FUNCTION WILL DELETE STUFF !!!
 *
 * Scan the provided directory and delete any file not in `hashesPresent`
 * @param hashesPresent
 * @param directory
 */
export function removeThumbnailsNotInHub(hashesPresent: Map<string, 1>, directory: string): void {

  deleteThumbQueue.pause();
  numberOfThumbsDeleted = 0;

  const crawler = new fdir()
    .withFullPaths()
    .filter((file: string) => {
      const  it: string = file.toLowerCase();
      return it.endsWith('.jpg') || it.endsWith('.mp4');
    })
    .crawl(directory);

  crawler.withPromise().then((files: string[]) => {

    files.forEach((file: string) => {
      const parsedPath = path.parse(file);
      const fileNameHash = parsedPath.name;

      if (!hashesPresent.has(fileNameHash)) {
        deleteThumbQueue.push(file);
        numberOfThumbsDeleted++;
      }
    });

    if (numberOfThumbsDeleted === 0) {
      GLOBALS.angularApp.sender.send('number-of-screenshots-deleted', 0);
    } else {
      deleteThumbQueue.resume(); // else only send message after the delete queue is finished
    }

  });

}

function deleteThumbQueueRunner(pathToFile: string, done): void {
  console.log('deleting:', pathToFile);

  fs.unlink(pathToFile, (err) => {
    done();
  });
}

/**
 * Prevent PC from going to sleep during screenshot extraction
 */
export function preventSleep(): void {
  console.log('preventing sleep');
  preventSleepIds.push(powerSaveBlocker.start('prevent-app-suspension'));
}

/**
 * Allow PC to go to sleep after screenshots were extracted
 */
function allowSleep(): void {
  console.log('allowing sleep');
  if (preventSleepIds.length) {
    preventSleepIds.forEach((id: number) => {
      powerSaveBlocker.stop(id);
    });
  }
  preventSleepIds = [];
}

function logPerformance(message: string, initial: number): void {
  console.log(message + Math.round((performance.now() - initial) / 100) / 10 + ' seconds.');
}


// =====================================================================================================================
//   MOVED FILES
// =====================================================================================================================

const fileExists = (p: string): Promise<boolean> => fs.promises.access(p).then(() => true, () => false);

/**
 * A "new" file with the same hash as a video the hub already knows, whose old file is provably gone, was moved / renamed.
 * Angular is told to point the existing entry at the new location -- tags, ratings, thumbnails, storyboards, clips and the
 * fingerprint all stay (they belong to the hash), so nothing has to be extracted again.
 *
 * A file whose old copy still exists is a real copy and is imported normally. If the old folder cannot be reached (offline
 * drive) nobody can tell whether it was moved or copied, so it is imported normally as well.
 */
async function tryLinkMovedFile(file: TempMetadataQueueObject): Promise<boolean> {
  if (knownByHash.size === 0 || skipLink.delete(file.fullPath)) { return false; }

  let st;
  try { st = await fs.promises.stat(file.fullPath); } catch (e) { return false; }

  const hash: string = await hashFileAsync(file.fullPath, st);
  const entries = knownByHash.get(hash);
  if (!entries || entries.length === 0) { return false; }

  for (let i = 0; i < entries.length; i++) {
    const old = entries[i];
    const oldSource = GLOBALS.selectedSourceFolders[old.inputSource];
    if (!oldSource) { continue; }

    const oldFull = path.join(oldSource.path, old.partialPath, old.fileName);
    if (normKey(oldFull) === normKey(file.fullPath)) { continue; }   // that is this very file
    if (!(await rootAliveAsync(oldSource.path))) { continue; }       // cannot tell: could be a copy
    if (await fileExists(oldFull)) { continue; }                     // still there: this is a copy

    GLOBALS.angularApp.sender.send('link-moved-file', {
      hash,
      from: { inputSource: old.inputSource, partialPath: old.partialPath, fileName: old.fileName },
      to: { inputSource: file.inputSource, partialPath: file.partialPath, fileName: file.name, cleanName: cleanUpFileName(file.name) },
      fileSize: st.size, mtime: Math.round(st.mtimeMs), birthtime: Math.round(st.birthtimeMs),
    });

    alreadyInAngular.delete(oldFull);
    alreadyInAngular.set(file.fullPath, 1);
    entries[i] = { inputSource: file.inputSource, partialPath: file.partialPath, fileName: file.name };
    return true;
  }
  return false;
}

/** Angular could not link the file (its entry is gone): import it as a normal new video */
export function importFileAnyway(p: { fullPath: string, inputSource: number, name: string, partialPath: string }): void {
  skipLink.add(p.fullPath);
  alreadyInAngular.set(p.fullPath, 1);
  metadataQueue.push({ fullPath: p.fullPath, inputSource: p.inputSource, name: p.name, partialPath: p.partialPath } as TempMetadataQueueObject);
  resumeMetadataQueue();
}

// =====================================================================================================================
//   START-UP: one folder at a time
// =====================================================================================================================

/**
 * At start every drive used to be crawled at the same moment (and a watcher started for each): several disks thrashing at
 * once. Now the folders are started one after the other; the next one begins when the scan of the previous one has ended.
 */
export function startFoldersOneByOne(list: { idx: number, path: string, watch: boolean }[], gapSeconds: number): void {
  const generation = startupGeneration;
  let chain: Promise<void> = Promise.resolve();

  list.forEach((item) => {
    chain = chain.then(async () => {
      if (generation !== startupGeneration) { return; }             // another hub was opened meanwhile
      activeScans.add(item.idx);
      startFileSystemWatching(item.path, item.idx, item.watch);
      await waitForScanEnd(item.idx, 20 * 60 * 1000);
      await sleepMs(Math.max(0, gapSeconds) * 1000);
    });
  });
}

// =====================================================================================================================
//   WHOLE DRIVES: exclusions, lightweight background monitor, reconnect detection
// =====================================================================================================================

/** `D:\`, `/`, `/Volumes/Name`, `/media/x` ... */
export function isDriveRoot(p: string): boolean {
  const n = path.normalize(p);
  if (process.platform === 'win32') { return /^[A-Za-z]:\\?$/.test(n); }
  return n === '/' || /^\/(Volumes|media|mnt)\/[^/]+\/?$/.test(n);
}

/** On whole-drive sources, system / junk folders are never scanned (user editable list) */
export function isExcludedDir(folderName: string, inputDir: string): boolean {
  if (!isDriveRoot(inputDir)) { return false; }
  const n = folderName.toLowerCase();
  return GLOBALS.driveExcludes.some((x: string) => x.toLowerCase() === n);
}

function pathHasExcludedFolder(fullPath: string, inputDir: string): boolean {
  const rel = path.relative(inputDir, fullPath);
  return rel.split(/[\\/]/).slice(0, -1).some((part: string) => part.startsWith('vha-') || isExcludedDir(part, inputDir));
}

/**
 * Is this folder / drive reachable? NEVER use the synchronous fs functions for this: on an unreachable network share,
 * a sleeping USB disk or an empty card reader Windows blocks for many seconds, and that would freeze the whole app.
 *   true  = reachable, false = definitely not there, null = no answer in time (state unknown)
 */
export function probeRoot(dir: string, timeoutMs: number = 8000): Promise<boolean | null> {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve(null); } }, timeoutMs);
    fs.access(dir, (err: any) => {
      if (done) { return; }
      done = true;
      clearTimeout(timer);
      resolve(!err);
    });
  });
}

/** `true` only when we are sure the folder is reachable (used before treating a missing file as deleted) */
export async function rootAliveAsync(dir: string): Promise<boolean> {
  return (await probeRoot(dir)) === true;
}

const sleepMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Is a drive really gone? Two different things must never be confused:
 *   - "no answer" (a busy disk, e.g. while it is being scanned or thumbnails are made, can take many seconds) = unknown
 *   - "not there" = gone, but only believed after a second check, because one failed check can be a hiccup
 */
export async function confirmedState(dir: string): Promise<'alive' | 'gone' | 'unknown'> {
  const first = await probeRoot(dir, 15000);
  if (first === true) { return 'alive'; }
  if (first === null) { return 'unknown'; }
  await sleepMs(3000);
  const second = await probeRoot(dir, 15000);
  return second === true ? 'alive' : second === null ? 'unknown' : 'gone';
}

function normKey(p: string): string {
  const n = path.normalize(p);
  return process.platform === 'win32' ? n.toLowerCase() : n;
}

function isUnder(file: string, dir: string): boolean {
  const f = normKey(file), d = normKey(dir).replace(/[\\/]+$/, '');
  return f.startsWith(d + path.sep) || f === d;
}

function isVideoFile(p: string): boolean {
  const ext = path.extname(p).slice(1).toLowerCase();
  return [...acceptableFiles, ...GLOBALS.additionalExtensions].includes(ext);
}

const lastScanTime: Map<number, number> = new Map();

interface LightWatcherState {
  base: string;
  watcher: any;
  timer: any;
  pending: Set<string>;
  busy: boolean;
}
const lightWatchers: Map<number, LightWatcherState> = new Map();

function sendSyncEvent(inputSource: number, added: number, removed: number): void {
  if (added || removed) {
    GLOBALS.angularApp.sender.send('drive-sync-event', { inputSource, added, removed, at: Date.now() });
  }
}

/**
 * After a full scan: tell Angular which known files vanished from this source.
 * Safe-guards: the drive must still be reachable and the scan must have found something.
 */
const forceRemoval: Set<number> = new Set();

/**
 * "Clean up missing files": scan one folder and remove from the hub everything that no longer exists, even when that is
 * most of it (normally such a scan is held back as suspicious).
 */
export function forceCleanupScan(inputSource: number): void {
  const folder = GLOBALS.selectedSourceFolders[inputSource];
  if (!folder) { return; }
  forceRemoval.add(inputSource);
  superFastSystemScan(folder.path, inputSource);
}

/**
 * The scan has read the folder. Only now (and only if it is trustworthy) tell Angular which videos are gone.
 *   - the drive must still be reachable: after an unplug the list is incomplete -> nothing is removed
 *   - a list that contains less than half of the videos we know is held back too (a drive that is half asleep, a folder
 *     that could not be read ...): the videos stay, the user is told, and "Clean up missing files" can still remove them
 */
async function finishScan(inputDir: string, inputSource: number, filesFound: number): Promise<void> {
  try {
    await finishScanChecked(inputDir, inputSource, filesFound);
  } finally {
    notifyScanEnded(inputSource);
  }
}

async function finishScanChecked(inputDir: string, inputSource: number, filesFound: number): Promise<void> {
  const forced = forceRemoval.delete(inputSource);
  const send = (ch: string, ...args: any[]) => { try { GLOBALS.angularApp.sender.send(ch, ...args); } catch (e) { /* window gone */ } };

  const state = await confirmedState(inputDir);
  if (state !== 'alive') {
    send('scan-aborted', inputSource, state);
    if (state === 'gone') { handleDriveDisconnected(inputSource); }
    return;
  }

  const found = allFoundFilesMap.get(inputSource) || new Map();
  let known = 0, stillThere = 0;
  alreadyInAngular.forEach((_v: 1, p: string) => {
    if (isUnder(p, inputDir)) { known++; if (found.has(p)) { stillThere++; } }
  });

  if (!forced && known >= 20 && stillThere < known * 0.5) {
    send('scan-suspicious', { inputSource, known, found: stillThere });
    send('scan-aborted', inputSource, 'suspicious');
    return;
  }

  send('all-files-found-in-dir', inputSource, found);
  await reportRemovedFiles(inputDir, inputSource, filesFound);
}

async function reportRemovedFiles(inputDir: string, inputSource: number, filesFound: number): Promise<void> {
  if (filesFound === 0 || !(await rootAliveAsync(inputDir))) { return; }
  const found = allFoundFilesMap.get(inputSource) || new Map();
  const removed: string[] = [];
  alreadyInAngular.forEach((_v: 1, p: string) => {
    if (isUnder(p, inputDir) && !found.has(p)) { removed.push(p); }
  });
  if (removed.length) {
    removed.forEach((p: string) => alreadyInAngular.delete(p));
    GLOBALS.angularApp.sender.send('files-removed', inputSource, removed);
    sendSyncEvent(inputSource, 0, removed.length);
  }
}

function queueNewVideo(fullPath: string, inputDir: string, inputSource: number): boolean {
  if (alreadyInAngular.has(fullPath)) { return false; }
  if (!allFoundFilesMap.has(inputSource)) { allFoundFilesMap.set(inputSource, new Map()); }
  allFoundFilesMap.get(inputSource).set(fullPath, 1);
  alreadyInAngular.set(fullPath, 1); // also prevents duplicates from repeated change events

  const parsed = path.parse(fullPath);
  const partial: string = path.relative(inputDir, parsed.dir).replace(/\\/g, '/');
  metadataQueue.push({
    fullPath, inputSource, name: parsed.base, partialPath: '/' + partial,
  } as TempMetadataQueueObject);
  return true;
}

/** a file that is still being copied must not be imported half way */
async function waitUntilStable(p: string): Promise<boolean> {
  let last = -1;
  for (let i = 0; i < 40; i++) {
    try {
      const st = await fs.promises.stat(p);
      if (st.size > 0 && st.size === last) { return true; }
      last = st.size;
    } catch (e) { return false; }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return true;
}

async function flushLightWatcher(inputSource: number): Promise<void> {
  const st = lightWatchers.get(inputSource);
  if (!st || st.busy) { return; }
  st.busy = true;
  let retryDelay = 2000;

  try {
    const paths = Array.from(st.pending);
    st.pending.clear();

    // an unplugged drive is NOT a deletion -- and a drive that is merely slow to answer is not unplugged either
    const state = await confirmedState(st.base);
    if (state === 'gone') { handleDriveDisconnected(inputSource); return; }
    if (state === 'unknown') {                    // busy: keep the events and look again later
      paths.forEach((p: string) => st.pending.add(p));
      retryDelay = 15000;
      return;
    }

    const gone: string[] = [];
    const present: { p: string, dir: boolean }[] = [];

    for (const p of paths) {
      if (pathHasExcludedFolder(p, st.base)) { continue; }
      try {
        const s = await fs.promises.stat(p);
        present.push({ p, dir: s.isDirectory() });
      } catch (e) { gone.push(p); }
    }

    // removals first, so Angular has marked the old entry as deleted before the new one (moved / renamed file)
    // arrives; Angular then copies tags, stars, notes over by matching the file hash.
    let removed = 0;
    const removedList: string[] = [];
    for (const g of gone) {
      if (alreadyInAngular.has(g)) { alreadyInAngular.delete(g); removedList.push(g); }
      else {                                        // maybe a whole folder disappeared / was renamed
        alreadyInAngular.forEach((_v: 1, known: string) => {
          if (isUnder(known, g) && normKey(known) !== normKey(g)) { removedList.push(known); }
        });
        removedList.forEach((k: string) => alreadyInAngular.delete(k));
      }
    }
    if (removedList.length) {
      removed = removedList.length;
      GLOBALS.angularApp.sender.send('files-removed', inputSource, removedList);
    }

    let added = 0;
    for (const { p, dir } of present) {
      if (dir) {
        const files: string[] = await new fdir()
          .exclude((d: string) => d.startsWith('vha-') || isExcludedDir(d, st.base))
          .withFullPaths().crawl(p).withPromise();
        for (const f of files) {
          if (isVideoFile(f) && !alreadyInAngular.has(f) && (await waitUntilStable(f))) {
            if (queueNewVideo(f, st.base, inputSource)) { added++; }
          }
        }
      } else if (isVideoFile(p) && !alreadyInAngular.has(p)) {
        if (await waitUntilStable(p)) {
          if (queueNewVideo(p, st.base, inputSource)) { added++; }
        }
      }
    }

    resumeMetadataQueue();
    sendSyncEvent(inputSource, added, removed);

  } catch (e) {
    console.log('light watcher flush error', e);
  } finally {
    st.busy = false;
    if (st.pending.size) { scheduleFlush(inputSource, retryDelay); }
  }
}

function scheduleFlush(inputSource: number, delay: number = 2000): void {
  const st = lightWatchers.get(inputSource);
  if (!st) { return; }
  clearTimeout(st.timer);
  st.timer = setTimeout(() => flushLightWatcher(inputSource), delay);
}

function attachNativeWatcher(state: LightWatcherState, inputDir: string, inputSource: number): void {
  try {
    state.watcher = fs.watch(inputDir, { recursive: true, persistent: true }, (_evt: string, filename: string | Buffer) => {
      if (!filename) { return; }
      state.pending.add(path.join(inputDir, filename.toString()));
      scheduleFlush(inputSource);
    });
    state.watcher.on('error', () => { handleWatcherError(inputDir, inputSource); });
  } catch (e) {
    console.log('could not start native watcher, periodic re-scan still active', e);
  }
}

/** the native watcher reported an error: only a drive that is really gone is "disconnected"; otherwise re-attach */
async function handleWatcherError(inputDir: string, inputSource: number): Promise<void> {
  const st = lightWatchers.get(inputSource);
  if (!st) { return; }
  try { st.watcher && st.watcher.close(); } catch (e) { /* ignore */ }

  const state = await confirmedState(inputDir);
  if (state === 'gone') { handleDriveDisconnected(inputSource); return; }

  setTimeout(() => {                                   // the drive is there (or busy): watch it again
    const current = lightWatchers.get(inputSource);
    if (current === st) { attachNativeWatcher(st, inputDir, inputSource); }
  }, 10000);
}

export function startLightWatcher(inputDir: string, inputSource: number): void {
  closeLightWatcher(inputSource);

  // 1) a normal full scan: picks up new files and files removed while the app was not running
  superFastSystemScan(inputDir, inputSource);

  // 2) native recursive watcher: one handle for the whole drive, almost no RAM
  const state: LightWatcherState = { base: inputDir, watcher: null, timer: null, pending: new Set(), busy: false };

  attachNativeWatcher(state, inputDir, inputSource);

  lightWatchers.set(inputSource, state);
  startMaintenanceTimers();
  console.log('light watcher started for', inputDir);
}

export function closeLightWatcher(inputSource: number): void {
  const st = lightWatchers.get(inputSource);
  if (!st) { return; }
  clearTimeout(st.timer);
  try { st.watcher && st.watcher.close(); } catch (e) { /* ignore */ }
  lightWatchers.delete(inputSource);
}

function handleDriveDisconnected(inputSource: number): void {
  announced.delete(inputSource);
  lastOnline.set(inputSource, false);                   // so the next successful check is seen as a re-connect
  closeLightWatcher(inputSource);
  const w = watcherMap.get(inputSource);
  if (w) { w.close(); }
  GLOBALS.angularApp.sender.send('directory-now-disconnected', inputSource);
}

// ---- timers: reconnect detection + periodic re-scan -------------------------------------------------------------------
let maintenanceTimer: any = null;
const lastOnline: Map<number, boolean> = new Map();

export function startMaintenanceTimers(): void {
  if (maintenanceTimer) { return; }
  maintenanceTimer = setInterval(maintenanceTick, 8000);
}

const announced: Set<number> = new Set();   // sources Angular has been told are connected

export function resetOnlineStates(): void {
  lastOnline.clear();
  announced.clear();
}

/** tell Angular a source is connected (cold start, or a drive that answered late) */
export function announceConnected(idx: number, folderPath: string): void {
  announced.add(idx);
  lastOnline.set(idx, true);
  GLOBALS.angularApp.sender.send('directory-now-connected', idx, folderPath);
}

let tickRunning = false;
const offlineStreak: Map<number, number> = new Map();

async function maintenanceTick(): Promise<void> {
  if (tickRunning) { return; }                         // a slow drive must never pile up checks
  tickRunning = true;

  try {
    const sources = GLOBALS.selectedSourceFolders || {};
    const keys = Object.keys(sources);

    // all drives are asked at the same time, each one with its own timeout
    const probes = await Promise.all(keys.map(async (key: string) => ({
      idx: parseInt(key, 10), src: sources[parseInt(key, 10)], online: await probeRoot(sources[parseInt(key, 10)].path),
    })));

    for (const { idx, src, online } of probes) {
      if (!src || online === null) { continue; }         // no answer = unknown, change nothing

      if (online) { offlineStreak.delete(idx); }
      else {
        const n = (offlineStreak.get(idx) || 0) + 1;     // one failed check is not "unplugged": needs two in a row
        offlineStreak.set(idx, n);
        if (n < 2) { continue; }
      }

      // a drive that did not answer at start (so Angular was never told) and answers now
      if (online && !announced.has(idx)) {
        announceConnected(idx, src.path);
        if (src.watch) { startFileSystemWatching(src.path, idx, true); }
        continue;
      }

      const was = lastOnline.get(idx);
      lastOnline.set(idx, online);
      if (was === undefined) { continue; }               // first observation, nothing changed yet

      if (online && !was) {                              // plugged in
        GLOBALS.angularApp.sender.send('directory-now-connected', idx, src.path);
        if (src.watch) { startFileSystemWatching(src.path, idx, true); }
      } else if (!online && was) {                       // unplugged
        announced.delete(idx);
        closeWatcher(idx);
        GLOBALS.angularApp.sender.send('directory-now-disconnected', idx);
      } else if (online && src.watch) {
        if (isDriveRoot(src.path) && !lightWatchers.has(idx)) {
          startFileSystemWatching(src.path, idx, true);  // the monitor was lost (e.g. after an error): start it again
        } else if (GLOBALS.resyncMinutes > 0 && lightWatchers.has(idx) && activeScans.size === 0) {   // never two scans at once
          const last = lastScanTime.get(idx) || 0;
          if (Date.now() - last >= GLOBALS.resyncMinutes * 60000) {
            superFastSystemScan(src.path, idx);          // safety net: native watchers can drop events
          }
        }
      }
    }
  } catch (e) {
    console.log('maintenance tick failed', e);
  } finally {
    tickRunning = false;
  }
}

/**
 * "Check connection now" button: look at every source right away and tell Angular the result explicitly
 * (fixes a status that got out of step, e.g. a drive shown as offline although it is there).
 */
export async function forceConnectionCheck(): Promise<void> {
  const sources = GLOBALS.selectedSourceFolders || {};
  await Promise.all(Object.keys(sources).map(async (key: string) => {
    const idx = parseInt(key, 10);
    const src = sources[idx];
    if (!src) { return; }
    const state = await confirmedState(src.path);
    if (state === 'unknown') { return; }
    offlineStreak.delete(idx);
    if (state === 'alive') {
      announceConnected(idx, src.path);
      if (src.watch && isDriveRoot(src.path) && !lightWatchers.has(idx)) { startFileSystemWatching(src.path, idx, true); }
    } else {
      announced.delete(idx);
      lastOnline.set(idx, false);
      closeWatcher(idx);
      GLOBALS.angularApp.sender.send('directory-now-disconnected', idx);
    }
  }));
}

/**
 * A file was moved by the app itself (bulk move): keep the "already known" list in sync so the watcher
 * does not import it a second time
 */
export function noteFileMoved(from: string, to: string): void {
  alreadyInAngular.delete(from);
  alreadyInAngular.set(to, 1);
}

export function noteFileMoveFailed(from: string, to: string): void {
  alreadyInAngular.set(from, 1);
  alreadyInAngular.delete(to);
}
