import { app, dialog, shell, BrowserWindow } from 'electron';

import * as path from 'path';
const fs = require('fs');
const trash = require('trash');
const exec = require('child_process').exec;

import { GLOBALS } from './main-globals';
import { ImageElement, FinalObject, InputSources } from '../interfaces/final-object.interface';
import { SettingsObject } from '../interfaces/settings-object.interface';
import { createDotPlsFile, writeVhaFileToDisk } from './main-support';
import { replaceThumbnailWithNewImage } from './main-extract';
import { closeWatcher, startWatcher, extractAnyMissingThumbs, removeThumbnailsNotInHub, pauseImport, resumeImport } from './main-extract-async';
import { startFingerprinting, cancelFingerprinting, countFingerprinted, pauseFingerprinting, resumeFingerprinting, listFingerprintSets } from './main-fingerprint';
import { findDuplicates, cancelDuplicateSearch, pauseDuplicateSearch, resumeDuplicateSearch } from './main-duplicates';
import { checkFiles, cancelCheck, expandPaths, pauseCheck, resumeCheck } from './main-check';
import {
  scanThumbs, scanFolder, repairThumbs, cancelThumbRepair, pauseThumbRepair, resumeThumbRepair
} from './main-thumbs-repair';
import { forceConnectionCheck, forceCleanupScan, importFileAnyway } from './main-extract-async';
import { refreshMediaInfo, cancelMediaInfo, pauseMediaInfo, resumeMediaInfo } from './main-mediainfo';
import { moveFiles, copyFiles, compareFrames, listDrivesAsync, openManyWithPlayer } from './main-files-ops';
import { findMultiIndexed, MultiIndexItem } from './main-multi-index';

/**
 * Set up the listeners
 * @param ipc
 * @param win
 * @param pathToAppData
 * @param systemMessages
 */
export function setUpIpcMessages(ipc, win, pathToAppData, systemMessages) {

  // ==================================================================================
  //   Offline index (fingerprints) & duplicate finder
  // ==================================================================================

  ipc.on('fp-get-stats', (event, items: { hash: string, profile?: string }[]) => {
    countFingerprinted(items).then((n: number) => event.sender.send('fp-stats', n));
  });

  ipc.on('fp-start', (event, items, settings) => {
    startFingerprinting(items, settings);
  });

  ipc.on('fp-cancel', () => {
    cancelFingerprinting();
  });

  ipc.on('fp-pause', () => { pauseFingerprinting(); });
  ipc.on('fp-resume', () => { resumeFingerprinting(); });

  /** every named fingerprint copy of this hub (folders can be pointed at one of them) */
  ipc.on('fp-list-sets', (event) => {
    listFingerprintSets().then((sets: string[]) => event.sender.send('fp-sets', sets));
  });

  ipc.on('dup-start', (event, items, settings) => {
    findDuplicates(items, settings);
  });

  ipc.on('dup-cancel', () => {
    cancelDuplicateSearch();
  });

  ipc.on('dup-pause', () => { pauseDuplicateSearch(); });
  ipc.on('dup-resume', () => { resumeDuplicateSearch(); });

  // ----- check NEW files against the library -----
  ipc.on('check-pick', (event, mode: 'files' | 'folder') => {
    dialog.showOpenDialog(win, {
      title: mode === 'folder' ? 'Choose a folder with new videos' : 'Choose new video files',
      properties: mode === 'folder' ? ['openDirectory'] : ['openFile', 'multiSelections'],
    }).then((res) => {
      if (res.canceled || !res.filePaths.length) { return; }
      expandPaths(res.filePaths).then((files: string[]) => event.sender.send('check-paths', files));
    });
  });

  ipc.on('check-expand', (event, paths: string[]) => {
    expandPaths(paths).then((files: string[]) => event.sender.send('check-paths', files));
  });

  ipc.on('check-start', (event, paths, items, settings) => { checkFiles(paths, items, settings); });
  ipc.on('check-cancel', () => { cancelCheck(); });
  ipc.on('check-pause', () => { pauseCheck(); });
  ipc.on('check-resume', () => { resumeCheck(); });

  // ----- drives, monitoring, media info, bulk file operations, compare -----
  ipc.on('check-folders-now', () => { forceConnectionCheck(); });
  ipc.on('cleanup-missing', (event, inputSource: number) => { forceCleanupScan(inputSource); });

  ipc.on('drives-list', (event) => { listDrivesAsync().then((list) => event.sender.send('drives-result', list)); });

  ipc.on('import-file-anyway', (event, payload) => { importFileAnyway(payload); });

  ipc.on('set-drive-options', (event, excludes: string[], resyncMinutes: number, sequential?: boolean, gapSeconds?: number) => {
    if (typeof sequential === 'boolean') { GLOBALS.startupSequential = sequential; }
    if (typeof gapSeconds === 'number' && gapSeconds >= 0) { GLOBALS.startupGapSeconds = gapSeconds; }
    if (Array.isArray(excludes)) { GLOBALS.driveExcludes = excludes.filter((x: string) => !!x && x.trim()).map((x: string) => x.trim()); }
    if (typeof resyncMinutes === 'number' && resyncMinutes >= 0) { GLOBALS.resyncMinutes = resyncMinutes; }
  });

  ipc.on('mediainfo-refresh', (event, items, workers) => { refreshMediaInfo(items, workers); });
  ipc.on('mediainfo-cancel', () => { cancelMediaInfo(); });
  ipc.on('mediainfo-pause', () => { pauseMediaInfo(); });
  ipc.on('mediainfo-resume', () => { resumeMediaInfo(); });

  ipc.on('pick-folder', (event, purpose: string, title: string) => {
    dialog.showOpenDialog(win, { title: title || 'Choose a folder', properties: ['openDirectory', 'createDirectory'] })
      .then((res) => {
        if (!res.canceled && res.filePaths.length) { event.sender.send('picked-folder', purpose, res.filePaths[0]); }
      });
  });

  ipc.on('move-files', (event, jobs, destDir: string, options?) => { moveFiles(jobs, destDir, options); });
  ipc.on('copy-files', (event, jobs, destDir: string, options) => { copyFiles(jobs, destDir, options); });
  ipc.on('compare-frames', (event, req) => { compareFrames(req); });

  /** the running import (scan / first import) can be paused from the Progress tab */
  ipc.on('import-pause', () => { pauseImport(); });
  ipc.on('import-resume', () => { resumeImport(); });

  /** files that are indexed more than once (the same video on disk, several hub entries) */
  ipc.on('multi-index-check', (event, items: MultiIndexItem[]) => { findMultiIndexed(items); });

  ipc.on('open-many-files', (event, execPath: string, files: string[], args: string) => {
    if (!files || !files.length) { return; }
    if (execPath) { openManyWithPlayer(execPath, files, args); }
    else { files.slice(0, 8).forEach((f: string) => shell.openPath(f)); }
  });

  // ----- thumbnails / storyboards -----
  ipc.on('thumbs-scan', (event, items) => { scanThumbs(items); });
  ipc.on('thumbs-repair', (event, items, workers, opts) => { repairThumbs(items, workers, opts); });
  ipc.on('folder-scan', (event, inputSource, items) => { scanFolder(inputSource, items); });
  ipc.on('thumbs-cancel', () => { cancelThumbRepair(); });
  ipc.on('thumbs-pause', () => { pauseThumbRepair(); });
  ipc.on('thumbs-resume', () => { resumeThumbRepair(); });

  /**
   * Export the whole catalog (everything the hub knows, incl. videos on offline drives) as CSV
   */
  ipc.on('export-catalog-csv', (event, rows: string[][]) => {
    dialog.showSaveDialog(win, {
      title: 'Export catalog',
      defaultPath: GLOBALS.hubName + '-catalog.csv',
      filters: [{ name: 'CSV', extensions: ['csv'] }],
    }).then((res) => {
      if (res.canceled || !res.filePath) { return; }
      const esc = (v: string) => '"' + String(v).replace(/"/g, '""') + '"';
      const text = '\ufeff' + rows.map((r: string[]) => r.map(esc).join(',')).join('\r\n');
      fs.writeFile(res.filePath, text, 'utf8', (err) => {
        event.sender.send('catalog-exported', err ? 'error' : res.filePath);
      });
    });
  });

  /**
   * Un-Maximize the window
   */
  ipc.on('un-maximize-window', (event) => {
    if (BrowserWindow.getFocusedWindow()) {
      BrowserWindow.getFocusedWindow().unmaximize();
    }
  });

  /**
   * Minimize the window
   */
  ipc.on('minimize-window', (event) => {
    if (BrowserWindow.getFocusedWindow()) {
      BrowserWindow.getFocusedWindow().minimize();
    }
  });

  /**
   * Open the explorer to the relevant file
   */
  ipc.on('open-in-explorer', (event, fullPath: string) => {
    shell.showItemInFolder(fullPath);
  });

  /**
   * Open a URL in system's default browser
   */
  ipc.on('please-open-url', (event, urlToOpen: string): void => {
    shell.openExternal(urlToOpen, { activate: true });
  });

  /**
   * Maximize the window
   */
  ipc.on('maximize-window', (event) => {
    if (BrowserWindow.getFocusedWindow()) {
      BrowserWindow.getFocusedWindow().maximize();
    }
  });

  /**
   * Open a particular video file clicked inside Angular
   */
  ipc.on('open-media-file', (event, fullFilePath) => {
    fs.access(fullFilePath, fs.constants.F_OK, (err: any) => {
      if (!err) {
        shell.openPath(path.normalize(fullFilePath));
      } else {
        event.sender.send('file-not-found');
      }
    });
  });

  /**
   * Open a particular video file clicked inside Angular at particular timestamp
   */
  ipc.on('open-media-file-at-timestamp', (event, executablePath, fullFilePath: string, args: string) => {
    fs.access(fullFilePath, fs.constants.F_OK, (err: any) => {
      if (!err) {
        const cmdline: string = `"${path.normalize(executablePath)}" "${path.normalize(fullFilePath)}" ${args}`;
        console.log(cmdline);
        exec(cmdline);
      } else {
        event.sender.send('file-not-found');
      }
    });
  });

  /**
   * Handle dragging a file out of VHA into a video editor (e.g. Vegas or Premiere)
   * if `imgPath` points to a file that does not exist, replace with default image
   */
  ipc.on('drag-video-out-of-electron', (event, filePath, imgPath): void => {
    fs.access(imgPath, fs.constants.F_OK, (err: any) => {
      if (!err) {
        event.sender.startDrag({
          file: filePath,
          icon: imgPath,
        });
      } else {
        const tempIcon: string = app.isPackaged ? './resources/assets/logo.png' : './src/assets/logo.png';
        event.sender.startDrag({
          file: filePath,
          icon: tempIcon,
        });
      }
    });
  });

  /**
   * Select default video player
   */
  ipc.on('select-default-video-player', (event) => {
    console.log('asking for default video player');
    dialog.showOpenDialog(win, {
      title: systemMessages.selectDefaultPlayer, // TODO: check if errors out now that this is in `main-ipc.ts`
      filters: [
        {
          name: 'Executable', // TODO: i18n fixme
          extensions: ['exe', 'app']
        }, {
          name: 'All files', // TODO: i18n fixme
          extensions: ['*']
        }
      ],
      properties: ['openFile']
    }).then(result => {
      const executablePath: string = result.filePaths[0];
      if (executablePath) {
        event.sender.send('preferred-video-player-returning', executablePath);
      }
    }).catch(err => {});
  });

  /**
   * Create and play the playlist
   * 1. filter out *FOLDER*
   * 2. save .pls file
   * 3. ask OS to open the .pls file
   */
  ipc.on('please-create-playlist', (event, playlist: ImageElement[], sourceFolderMap: InputSources, execPath: string) => {

    const cleanPlaylist: ImageElement[] = playlist.filter((element: ImageElement) => {
      return element.cleanName !== '*FOLDER*';
    });

    const savePath: string = path.join(GLOBALS.settingsPath, 'temp.pls');

    if (cleanPlaylist.length) {
      createDotPlsFile(savePath, cleanPlaylist, sourceFolderMap, () => {

        if (execPath) { // if `preferredVideoPlayer` is sent
          const cmdline: string = `"${path.normalize(execPath)}" "${path.normalize(savePath)}"`;
          console.log(cmdline);
          exec(cmdline);
        } else {
          shell.openPath(savePath);
        }
      });
    }
  });

  /**
   * Delete file from computer (send to recycling bin / trash) or dangerously delete (bypass trash)
   */
  ipc.on('delete-video-file', (event, basePath: string, item: ImageElement, dangerousDelete: boolean): void => {
    const fileToDelete = path.join(basePath, item.partialPath, item.fileName);

    if (dangerousDelete) {

      fs.unlink(fileToDelete, (err) => {
        if (err) {
          console.log('ERROR:', fileToDelete + ' was NOT deleted');
        } else {
          notifyFileDeleted(event, fileToDelete, item);
        }
      });

    } else {

      (async () => {
        await trash(fileToDelete);
        notifyFileDeleted(event, fileToDelete, item);
      })();

    }
  });

  /**
   * Helper function for `delete-video-file`
   * @param event
   * @param fileToDelete
   * @param item
   */
  function notifyFileDeleted(event, fileToDelete, item) {
    fs.access(fileToDelete, fs.constants.F_OK, (err: any) => {
      if (err) {
        console.log('FILE DELETED SUCCESS !!!');
        event.sender.send('file-deleted', item);
      }
    });
  }

  /**
   * Method to replace thumbnail of a particular item
   */
  ipc.on('replace-thumbnail', (event, pathToIncomingJpg: string, item: ImageElement) => {
    const fileToReplace: string = path.join(
        GLOBALS.selectedOutputFolder,
        'vha-' + GLOBALS.hubName,
        'thumbnails',
        item.hash + '.jpg'
      );

    const height: number = GLOBALS.screenshotSettings.height;

    replaceThumbnailWithNewImage(fileToReplace, pathToIncomingJpg, height)
      .then(success => {
        if (success) {
          event.sender.send('thumbnail-replaced');
        }
      })
      .catch((err) => {});

  });

  /**
   * Summon system modal to choose INPUT directory
   * where all the videos are located
   */
  ipc.on('choose-input', (event) => {
    dialog.showOpenDialog(win, {
      properties: ['openDirectory']
    }).then(result => {
      const inputDirPath: string = result.filePaths[0];
      if (inputDirPath) {
        event.sender.send('input-folder-chosen', inputDirPath);
      }
    }).catch(err => {});
  });

  /**
   * Summon system modal to choose NEW input directory for a now-disconnected folder
   * where all the videos are located
   */
  ipc.on('reconnect-this-folder', (event, inputSource: number) => {
    dialog.showOpenDialog(win, {
      properties: ['openDirectory']
    }).then(result => {
      const inputDirPath: string = result.filePaths[0];
      if (inputDirPath) {
        event.sender.send('old-folder-reconnected', inputSource, inputDirPath);
      }
    }).catch(err => {});
  });

  /**
   * Stop watching a particular folder
   */
  ipc.on('stop-watching-folder', (event, watchedFolderIndex: number) => {
    console.log('stop watching:', watchedFolderIndex);
    if (GLOBALS.selectedSourceFolders[watchedFolderIndex]) { GLOBALS.selectedSourceFolders[watchedFolderIndex].watch = false; }
    closeWatcher(watchedFolderIndex);
  });

  /**
   * Stop watching a particular folder
   */
  ipc.on('start-watching-folder', (event, watchedFolderIndex: string, path2: string, persistent: boolean, extract?: any, filters?: any) => {
    // annoyingly it's not a number :     ^^^^^^^^^^^^^^^^^^ -- because object keys are strings :(
    console.log('start watching:', watchedFolderIndex, path2, persistent);
    startWatcher(parseInt(watchedFolderIndex, 10), path2, persistent, extract, filters);
  });

  /**
   * the user changed the extraction choices of one source folder
   */
  ipc.on('set-folder-filters', (event, inputSource: number, filters: any) => {
    const folder = GLOBALS.selectedSourceFolders[inputSource];
    if (folder) { folder.filters = filters || undefined; }
  });

  ipc.on('set-folder-extract', (event, inputSource: number, extract: any) => {
    const folder = GLOBALS.selectedSourceFolders[inputSource];
    if (folder) { folder.extract = extract; }
  });

  /**
   * extract any missing thumbnails
   */
  ipc.on('add-missing-thumbnails', (event, finalArray: ImageElement[], extractClips: boolean) => {
    extractAnyMissingThumbs(finalArray);
  });

  /**
   * Remove any thumbnails for files no longer present in the hub
   */
  ipc.on('clean-old-thumbnails', (event, finalArray: ImageElement[]) => {
    // !!! WARNING
    const screenshotOutputFolder: string = path.join(GLOBALS.selectedOutputFolder, 'vha-' + GLOBALS.hubName);
    // !! ^^^^^^^^^^^^^^^^^^^^^^ - make sure this points to the folder with screenshots only!

    const allHashes: Map<string, 1> = new Map();

    finalArray
      .filter((element: ImageElement) => { return !element.deleted; })
      .forEach((element: ImageElement) => {
        allHashes.set(element.hash, 1);
      });
    removeThumbnailsNotInHub(allHashes, screenshotOutputFolder); // WARNING !!! this function will delete stuff
  });

  /**
   * Summon system modal to choose OUTPUT directory
   * where the final .vha2 file, vha-folder, and all screenshots will be saved
   */
  ipc.on('choose-output', (event) => {
    dialog.showOpenDialog(win, {
      properties: ['openDirectory']
    }).then(result => {
      const outputDirPath: string = result.filePaths[0];
      if (outputDirPath) {
        event.sender.send('output-folder-chosen', outputDirPath);
      }
    }).catch(err => {});
  });

  /**
   * Try to rename the particular file
   */
  ipc.on('try-to-rename-this-file', (event, sourceFolder: string, relPath: string, file: string, renameTo: string, index: number): void => {
    console.log('renaming file:');

    const original: string = path.join(sourceFolder, relPath, file);
    const newName: string = path.join(sourceFolder, relPath, renameTo);

    console.log(original);
    console.log(newName);

    let success = true;
    let errMsg: string;

    // check if already exists first
    if (fs.existsSync(newName)) {
      console.log('some file already EXISTS WITH THAT NAME !!!');
      success = false;
      errMsg = 'RIGHTCLICK.errorFileNameExists';
    } else {
      try {
        fs.renameSync(original, newName);
      } catch (err) {
        success = false;
        console.log(err);
        if (err.code === 'ENOENT') {
          // const pathObj = path.parse(err.path);
          // console.log(pathObj);
          errMsg = 'RIGHTCLICK.errorFileNotFound';
        } else {
          errMsg = 'RIGHTCLICK.errorSomeError';
        }
      }
    }

    event.sender.send('rename-file-response', index, success, renameTo, file, errMsg);
  });

  /**
   * Close the window / quit / exit the app
   */
  ipc.on('close-window', (event, settingsToSave: SettingsObject, finalObjectToSave: FinalObject) => {
    // convert shortcuts map to object
    settingsToSave.shortcuts = <any>Object.fromEntries(settingsToSave.shortcuts);

    const json = JSON.stringify(settingsToSave);

    try {
      fs.statSync(path.join(pathToAppData, 'video-hub-app-2'));
    } catch (e) {
      fs.mkdirSync(path.join(pathToAppData, 'video-hub-app-2'));
    }

    // TODO -- catch bug if user closes before selecting the output folder ?!??
    fs.writeFile(path.join(GLOBALS.settingsPath, 'settings.json'), json, 'utf8', () => {
      if (finalObjectToSave !== null) {

        writeVhaFileToDisk(finalObjectToSave, GLOBALS.currentlyOpenVhaFile, () => {
          try {
            GLOBALS.readyToQuit = true;
            BrowserWindow.getFocusedWindow().close();
          } catch {}
        });

      } else {
        try {
          GLOBALS.readyToQuit = true;
          BrowserWindow.getFocusedWindow().close();
        } catch {}
      }
    });
  });

}
