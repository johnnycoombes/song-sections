import { app, BrowserWindow, dialog, ipcMain, Menu, shell, type MenuItemConstructorOptions } from "electron";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, stat } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { VERSION } from "../../../src/core/about.js";
import { hostActivity } from "../../../src/core/pace.js";
import { sectionKeys } from "../../../src/key/key.js";
import type { DialogMode, StructurePrefs } from "../../../src/dialog/protocol.js";
import {
  defaultSingleSliceName,
  exportAllFullStems,
  exportBundle,
  exportFullSource,
  exportMarkerFiles,
  exportSingleMarkerFile,
  exportSingleSlice,
  exportSourceSlices,
} from "../export/audio.js";
import { exportAbletonLiveProject } from "../export/abletonAls.js";
import { MARKER_FORMAT_META, type MarkerExportInput } from "../export/markers.js";
import { safeFileName, sureKeyShort } from "../export/naming.js";
import {
  ALL_MARKER_FORMATS,
  type AbletonExportOptions,
  type AppInitState,
  type BatchExportOptions,
  type BeatgridOverride,
  type ExportResult,
  type MarkerFormat,
  type QuickExportRequest,
  type RekordboxAnlzStatus,
  type RekordboxLibrarySnapshot,
  type RekordboxLibraryTrackDetail,
  type RekordboxPhraseExportResult,
  type RekordboxPhraseMood,
  type SetCacheDirResult,
  type SettingsState,
  type StandaloneExportSnapshot,
} from "../shared/ipc.js";
import {
  discoverRekordboxAnlzRoots,
  inspectRekordboxTrack,
  scanTrackAnlzFiles,
  writeRekordboxSongStructure,
} from "../export/rekordboxAnlz.js";
import {
  commitPhrasesWithRbox,
  getDefaultRboxBrowseDir,
  inspectRekordboxLibraryTrackDetail,
  inspectTrackWithRbox,
  isRekordboxAppRunning,
  loadRekordboxLibrarySnapshot,
} from "../export/rboxBridge.js";
import {
  clearStorageCache,
  inspectStorageUsage,
  loadDesktopConfig,
  migrateStorageData,
  normalizeDirPath,
  resolveStorageDir,
  saveDesktopConfig,
} from "./config.js";
import { SUPPORTED_AUDIO_EXTENSIONS, type FallbackWebAudioDecoder } from "./decoder.js";
import { startDesktopMediaServer, type DesktopMediaServer } from "./mediaServer.js";
import { loadRecentFiles, recordRecentFile } from "./recent.js";
import { DesktopSessionManager } from "./session.js";

const AUDIO_FILE_FILTERS: Electron.FileFilter[] = [
  { name: "Audio Files", extensions: [...SUPPORTED_AUDIO_EXTENSIONS] },
  { name: "Uncompressed Audio (WAV / AIFF)", extensions: ["wav", "aif", "aiff", "aifc"] },
  { name: "Compressed / Lossless (MP3 / FLAC / OGG / M4A)", extensions: ["mp3", "flac", "ogg", "opus", "m4a", "aac", "wma", "webm", "mp4"] },
  { name: "All Files", extensions: ["*"] },
];

function extractFileFromArgv(argv: string[]): string | null {
  const args = app.isPackaged ? argv.slice(1) : argv.slice(2);
  for (const arg of args) {
    if (!arg || arg.startsWith("-")) continue;
    const ext = extname(arg).replace(/^\./, "").toLowerCase();
    if ((SUPPORTED_AUDIO_EXTENSIONS as readonly string[]).includes(ext) && existsSync(arg)) {
      return resolve(arg);
    }
  }
  return null;
}

let mainWindow: BrowserWindow | null = null;
let mediaServer: DesktopMediaServer | null = null;
let session: DesktopSessionManager | null = null;
let pendingInitialFile: string | null = extractFileFromArgv(process.argv);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    const file = extractFileFromArgv(argv);
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      if (file) mainWindow.webContents.send("file:open-request", file);
    } else if (file) {
      pendingInitialFile = file;
    }
  });
}

function getResourcesRoot(): string {
  // Packaged: resources/ holds models/, native/, bin/, licenses/
  // Dev: desktop/dist/main.cjs -> repo root is ../..
  return app.isPackaged ? process.resourcesPath : resolve(__dirname, "..", "..");
}

function getRendererHtml(): string {
  const htmlPath = join(__dirname, "renderer", "index.html");
  return readFileSync(htmlPath, "utf8");
}

function createWebAudioFallbackDecoder(): FallbackWebAudioDecoder {
  const pending = new Map<string, { resolve: () => void; reject: (err: Error) => void }>();
  ipcMain.on("audio:decode-done", (_event, payload: { uploadId: string; error?: string }) => {
    const p = pending.get(payload.uploadId);
    if (!p) return;
    pending.delete(payload.uploadId);
    if (payload.error) p.reject(new Error(payload.error));
    else p.resolve();
  });

  return (inputPath, outputPath, signal) =>
    new Promise<void>((resolvePromise, rejectPromise) => {
      if (!mainWindow || !mediaServer) {
        return rejectPromise(new Error("Audio decoder window is not ready."));
      }
      const uploadId = randomUUID();
      const urls = mediaServer.registerDecodeSlot(uploadId, inputPath, outputPath);
      const cleanup = () => {
        pending.delete(uploadId);
        mediaServer?.clearDecodeSlot(uploadId);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        const err = new Error("Decoding cancelled");
        err.name = "AbortError";
        rejectPromise(err);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      pending.set(uploadId, {
        resolve: () => {
          cleanup();
          resolvePromise();
        },
        reject: (err) => {
          cleanup();
          rejectPromise(err);
        },
      });
      mainWindow.webContents.send("audio:decode-request", urls);
    });
}

function buildAppMenu(getCacheDir: () => string): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: "File",
      submenu: [
        {
          label: "Open Audio File…",
          accelerator: "CmdOrCtrl+O",
          click: () => mainWindow?.webContents.send("menu:action", "open"),
        },
        {
          label: "Browse Rekordbox 7 Library…",
          accelerator: "CmdOrCtrl+L",
          click: () => mainWindow?.webContents.send("menu:action", "rekordbox-library"),
        },
        { type: "separator" },
        {
          label: "Export Slices / Stems / Markers…",
          accelerator: "CmdOrCtrl+E",
          click: () => mainWindow?.webContents.send("menu:action", "export"),
        },
        {
          label: "Export Ableton Live Set (.als)…",
          accelerator: "CmdOrCtrl+Shift+A",
          click: () => mainWindow?.webContents.send("menu:action", "export-ableton"),
        },
        {
          label: "Export Markers…",
          accelerator: "CmdOrCtrl+Shift+M",
          click: () => mainWindow?.webContents.send("menu:action", "export-markers"),
        },
        { type: "separator" },
        {
          label: "Settings…",
          accelerator: "CmdOrCtrl+,",
          click: () => mainWindow?.webContents.send("menu:action", "settings"),
        },
        { type: "separator" },
        { role: "quit", label: "Exit" },
      ],
    },
    {
      label: "Edit",
      submenu: [{ role: "undo" }, { role: "redo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Tools",
      submenu: [
        {
          label: "Beatgrid Editor & Metronome…",
          accelerator: "CmdOrCtrl+B",
          click: () => mainWindow?.webContents.send("menu:action", "beatgrid-editor"),
        },
        { type: "separator" },
        {
          label: "Settings (Cache Folder)…",
          click: () => mainWindow?.webContents.send("menu:action", "settings"),
        },
        {
          label: "Open Cache Folder",
          click: () => {
            const dir = getCacheDir();
            void mkdir(dir, { recursive: true }).then(() => shell.openPath(dir));
          },
        },
      ],
    },
    {
      label: "Help",
      submenu: [
        {
          label: "Song Sections Website",
          click: () => void shell.openExternal("https://www.surrealmachines.com/song-sections/"),
        },
        {
          label: "GitHub Repository",
          click: () => void shell.openExternal("https://github.com/SurrealMachines/song-sections"),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function boot(): Promise<void> {
  const userDataDir = app.getPath("userData");
  const config = await loadDesktopConfig(userDataDir);
  let currentStorageDir = resolveStorageDir(userDataDir, config);
  await mkdir(currentStorageDir, { recursive: true }).catch(() => {
    // If a previously configured drive/folder is unavailable, fall back to default userData.
    currentStorageDir = userDataDir;
  });

  const tempDir = join(app.getPath("temp"), "song-sections-desktop");
  const resourcesRoot = getResourcesRoot();
  const activity = hostActivity();

  mediaServer = await startDesktopMediaServer({
    html: getRendererHtml(),
    activity,
    structureProgress: () => session?.getStructureProgress() ?? { state: "none", percent: 0 },
    openUrl: async (url) => {
      try {
        await shell.openExternal(url);
        return true;
      } catch {
        return false;
      }
    },
  });

  const fallbackDecoder = createWebAudioFallbackDecoder();

  session = new DesktopSessionManager({
    storageDir: currentStorageDir,
    tempDir,
    resourcesRoot,
    activity,
    mediaServer,
    fallbackDecoder,
    onProgress: (p) => mainWindow?.webContents.send("op:progress", p),
  });

  const getCacheDir = () => currentStorageDir;
  const setCacheDir = (dir: string) => {
    currentStorageDir = dir;
  };

  buildAppMenu(getCacheDir);
  registerIpc(userDataDir, getCacheDir, setCacheDir);

  mainWindow = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 960,
    minHeight: 620,
    title: "Song Sections",
    backgroundColor: "#242424",
    autoHideMenuBar: false,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  // Prevent accidental navigation if a file is dropped outside drop zones.
  mainWindow.webContents.on("will-navigate", (e, url) => {
    if (!url.startsWith(mediaServer!.baseUrl)) e.preventDefault();
  });

  await mainWindow.loadURL(mediaServer.baseUrl);
}

async function readSettingsState(userDataDir: string, cacheDir: string): Promise<SettingsState> {
  const defaultCacheDir = resolve(userDataDir);
  const resolved = resolve(cacheDir);
  return {
    cacheDir: resolved,
    defaultCacheDir,
    isCustom: normalizeDirPath(resolved) !== normalizeDirPath(defaultCacheDir),
    usage: await inspectStorageUsage(resolved),
  };
}

function registerIpc(userDataDir: string, getCacheDir: () => string, setCacheDir: (dir: string) => void): void {
  ipcMain.handle("app:init", async (): Promise<AppInitState> => {
    const initial = pendingInitialFile;
    pendingInitialFile = null;
    return {
      version: VERSION,
      recentFiles: await loadRecentFiles(userDataDir),
      models: await session!.getModelsStatus(),
      settings: await readSettingsState(userDataDir, getCacheDir()),
      initialFile: initial,
    };
  });

  ipcMain.handle("settings:get", async (): Promise<SettingsState> => {
    return await readSettingsState(userDataDir, getCacheDir());
  });

  ipcMain.handle("settings:choose-cache-folder", async (): Promise<string | null> => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "Choose Cache Folder",
      defaultPath: getCacheDir(),
      properties: ["openDirectory", "createDirectory"],
    });
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });

  ipcMain.handle(
    "settings:set-cache-folder",
    async (_e, folderPath: string | null, moveExisting: boolean): Promise<SetCacheDirResult> => {
      const oldDir = getCacheDir();
      const targetDir = folderPath && folderPath.trim().length > 0 ? resolve(folderPath.trim()) : resolve(userDataDir);
      const isCustom = normalizeDirPath(targetDir) !== normalizeDirPath(userDataDir);

      await session!.prepareForCacheChange();
      await mkdir(targetDir, { recursive: true });

      let movedDirs: string[] = [];
      if (moveExisting && normalizeDirPath(oldDir) !== normalizeDirPath(targetDir)) {
        const res = await migrateStorageData(oldDir, targetDir);
        movedDirs = res.movedDirs;
      }

      await saveDesktopConfig(userDataDir, { cacheDir: isCustom ? targetDir : null });
      setCacheDir(targetDir);
      await session!.setStorageDir(targetDir);

      return {
        settings: await readSettingsState(userDataDir, targetDir),
        models: await session!.getModelsStatus(),
        movedDirs,
      };
    },
  );

  ipcMain.handle("file:dialog", async (): Promise<string | null> => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "Open Audio File",
      properties: ["openFile"],
      filters: AUDIO_FILE_FILTERS,
    });
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });

  ipcMain.handle("file:open", async (_e, filePath: string) => {
    const payload = await session!.openFile(filePath);
    if (payload) {
      await recordRecentFile(userDataDir, filePath);
      mainWindow?.setTitle(`${payload.trackName} — Song Sections`);
    }
    return payload;
  });

  ipcMain.handle("op:cancel", () => {
    session?.cancelOperation();
  });

  ipcMain.handle(
    "mode:switch",
    async (_e, mode: DialogMode, opts?: { download?: boolean; prefs?: StructurePrefs; keyInNames?: boolean }) => {
      return await session!.switchMode(mode, opts);
    },
  );

  ipcMain.handle("mode:reanalyse", async (_e, prefs?: StructurePrefs, keyInNames?: boolean) => {
    return await session!.reanalyse(prefs, keyInNames);
  });

  ipcMain.handle("beatgrid:apply", (_e, override: BeatgridOverride | null) => {
    return session?.applyBeatgridOverride(override) ?? null;
  });

  ipcMain.handle("models:download", async () => {
    return await session!.downloadModels();
  });

  ipcMain.handle("export:quick", async (_e, req: QuickExportRequest): Promise<ExportResult> => {
    const ctx = session?.getExportContext();
    if (!ctx || !mainWindow) throw new Error("No audio file is currently open.");
    await session!.savePreferences(ctx.mode, req.prefs, req.keyInNames);

    // Single section / pattern slice -> Save WAV dialog
    if (req.target === "audioSection" || req.target === "simpler") {
      const sec = req.sections[req.index];
      if (!sec) throw new Error("Selected section was not found.");
      const key =
        req.keyInNames && ctx.harmony && req.source !== "drums"
          ? sureKeyShort(sectionKeys(ctx.harmony, [sec])[0])
          : null;
      const defaultName = defaultSingleSliceName(ctx.trackName, req.source, sec, key);
      const picked = await dialog.showSaveDialog(mainWindow, {
        title: `Export ${sec.label} as WAV`,
        defaultPath: defaultName,
        filters: [{ name: "WAV Audio", extensions: ["wav"] }],
      });
      if (picked.canceled || !picked.filePath) return { cancelled: true, outputPath: "", isDirectory: false, fileCount: 0, summary: "" };
      await exportSingleSlice(ctx, req.source, sec, req.index === req.sections.length - 1, picked.filePath);
      return {
        outputPath: picked.filePath,
        isDirectory: false,
        fileCount: 1,
        summary: `Exported "${basename(picked.filePath)}"`,
      };
    }

    // Full source WAV (full stem or full mix) -> Save WAV dialog
    if (req.target === "audioWhole") {
      const suffix = req.source === "mix" ? "mix" : req.source;
      const picked = await dialog.showSaveDialog(mainWindow, {
        title: `Export full ${suffix} as WAV`,
        defaultPath: `${safeFileName(`${ctx.trackName} - ${suffix}`)}.wav`,
        filters: [{ name: "WAV Audio", extensions: ["wav"] }],
      });
      if (picked.canceled || !picked.filePath) return { cancelled: true, outputPath: "", isDirectory: false, fileCount: 0, summary: "" };
      await exportFullSource(ctx, req.source, picked.filePath);
      return {
        outputPath: picked.filePath,
        isDirectory: false,
        fileCount: 1,
        summary: `Exported full ${suffix} WAV`,
      };
    }

    // All slices of a single source -> Folder dialog
    if (req.target === "drumRack") {
      const picked = await dialog.showOpenDialog(mainWindow, {
        title: `Choose folder for ${req.source} WAV slices`,
        properties: ["openDirectory", "createDirectory"],
      });
      if (picked.canceled || picked.filePaths.length === 0) return { cancelled: true, outputPath: "", isDirectory: true, fileCount: 0, summary: "" };
      const unitLabel = req.unit === "patterns" ? "patterns" : "sections";
      const destDir = join(picked.filePaths[0], safeFileName(`${ctx.trackName} - ${req.source} ${unitLabel}`));
      const written = await exportSourceSlices(ctx, req.source, req.sections, req.keyInNames, destDir);
      return {
        outputPath: destDir,
        isDirectory: true,
        fileCount: written.length,
        summary: `Exported ${written.length} ${req.source} WAV ${written.length === 1 ? "slice" : "slices"}`,
      };
    }

    // All stems + slices + markers bundle -> Folder dialog
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "Choose folder for stems, slices, and markers",
      properties: ["openDirectory", "createDirectory"],
    });
    if (picked.canceled || picked.filePaths.length === 0) return { cancelled: true, outputPath: "", isDirectory: true, fileCount: 0, summary: "" };
    const bundle = await exportBundle(
      ctx,
      {
        sections: req.sections,
        stems: req.stems,
        exportMixSlices: false,
        exportFullStems: true,
        exportStemSlices: true,
        markerFormats: ALL_MARKER_FORMATS,
        keyInNames: req.keyInNames,
      },
      picked.filePaths[0],
    );
    return {
      outputPath: bundle.outputDir,
      isDirectory: true,
      fileCount: bundle.files.length,
      summary: `Exported ${bundle.files.length} stem, slice, and marker files`,
    };
  });

  ipcMain.handle("export:batch", async (_e, opts: BatchExportOptions): Promise<ExportResult> => {
    const ctx = session?.getExportContext();
    if (!ctx || !mainWindow) throw new Error("No audio file is currently open.");
    await session!.savePreferences(ctx.mode, opts.snapshot.prefs, opts.keyInNames);

    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "Choose export destination folder",
      properties: ["openDirectory", "createDirectory"],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { cancelled: true, outputPath: "", isDirectory: true, fileCount: 0, summary: "" };
    }

    const fileStat = ctx.audioFilePath ? await stat(ctx.audioFilePath).catch(() => null) : null;
    const bundle = await exportBundle(
      { ...ctx, fileSizeBytes: fileStat?.size ?? null },
      {
        sections: opts.snapshot.sections,
        pieces: opts.snapshot.pieces,
        sliceBy: opts.snapshot.sliceBy,
        stems: opts.snapshot.stems,
        exportMixSlices: opts.exportMixSlices,
        exportFullStems: opts.exportFullStems,
        exportStemSlices: opts.exportStemSlices,
        markerFormats: opts.markerFormats,
        keyInNames: opts.keyInNames,
      },
      picked.filePaths[0],
    );

    return {
      outputPath: bundle.outputDir,
      isDirectory: true,
      fileCount: bundle.files.length,
      summary: `Exported ${bundle.files.length} ${bundle.files.length === 1 ? "file" : "files"}`,
    };
  });

  ipcMain.handle("export:ableton", async (_e, opts: AbletonExportOptions): Promise<ExportResult> => {
    const ctx = session?.getExportContext();
    if (!ctx || !mainWindow) throw new Error("No audio file is currently open.");
    await session!.savePreferences(ctx.mode, opts.snapshot.prefs, opts.keyInNames);

    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "Choose Parent Folder for Ableton Live Project",
      properties: ["openDirectory", "createDirectory"],
    });
    if (picked.canceled || picked.filePaths.length === 0) {
      return { cancelled: true, outputPath: "", isDirectory: false, fileCount: 0, summary: "" };
    }

    const res = await exportAbletonLiveProject(
      ctx,
      {
        sections: opts.snapshot.sections,
        layout: opts.layout,
        includeMix: opts.includeMix,
        includeStems: opts.includeStems,
        liveVersion: opts.liveVersion,
        keyInNames: opts.keyInNames,
      },
      picked.filePaths[0],
    );

    const parts: string[] = [`${res.trackCount} ${res.trackCount === 1 ? "track" : "tracks"}`];
    if (res.locatorCount > 0) parts.push(`${res.locatorCount} locators`);
    if (res.sceneCount > 0) parts.push(`${res.sceneCount} scenes`);
    const verLabel = opts.liveVersion === "live12" ? "Live 12" : "Live 11+";

    return {
      outputPath: res.alsPath,
      isDirectory: false,
      fileCount: res.sampleFiles.length + 1,
      summary: `Exported Ableton ${verLabel} project "${basename(res.alsPath)}" (${parts.join(", ")})`,
    };
  });

  ipcMain.handle(
    "export:markers",
    async (_e, snapshot: StandaloneExportSnapshot, format: MarkerFormat | "all"): Promise<ExportResult> => {
      const ctx = session?.getExportContext();
      if (!ctx || !mainWindow) throw new Error("No audio file is currently open.");
      const fileStat = ctx.audioFilePath ? await stat(ctx.audioFilePath).catch(() => null) : null;

      const markerInput: MarkerExportInput = {
        trackName: ctx.trackName,
        audioFileName: ctx.audioFileName,
        audioFilePath: ctx.audioFilePath,
        fileSizeBytes: fileStat?.size ?? null,
        durationSec: ctx.durationSec,
        mode: ctx.mode,
        sections: snapshot.sections,
        bpm: ctx.bpm,
        beats: ctx.beats,
        downbeats: ctx.downbeats,
        harmony: ctx.harmony,
        keyInNames: snapshot.keyInNames,
        stems: snapshot.stems,
      };

      if (format === "all") {
        const picked = await dialog.showOpenDialog(mainWindow, {
          title: "Choose folder for marker files",
          properties: ["openDirectory", "createDirectory"],
        });
        if (picked.canceled || picked.filePaths.length === 0) {
          return { cancelled: true, outputPath: "", isDirectory: true, fileCount: 0, summary: "" };
        }
        const written = await exportMarkerFiles(markerInput, ALL_MARKER_FORMATS, picked.filePaths[0]);
        return {
          outputPath: picked.filePaths[0],
          isDirectory: true,
          fileCount: written.length,
          summary: `Exported ${written.length} marker files (CSV, JSON, Audacity, REAPER, CUE, Rekordbox XML)`,
        };
      }

      const meta = MARKER_FORMAT_META[format];
      const picked = await dialog.showSaveDialog(mainWindow, {
        title: `Export ${meta.label}`,
        defaultPath: `${safeFileName(ctx.trackName)}${meta.suffix}`,
        filters: [{ name: meta.filterName, extensions: [meta.extension] }],
      });
      if (picked.canceled || !picked.filePath) {
        return { cancelled: true, outputPath: "", isDirectory: false, fileCount: 0, summary: "" };
      }
      await exportSingleMarkerFile(markerInput, format, picked.filePath);
      return {
        outputPath: picked.filePath,
        isDirectory: false,
        fileCount: 1,
        summary: `Exported ${meta.label} to "${basename(picked.filePath)}"`,
      };
    },
  );

  const resourcesRoot = getResourcesRoot();

  ipcMain.handle(
    "rekordbox:find-anlz",
    async (
      _e,
      snapshot: StandaloneExportSnapshot,
      mood: RekordboxPhraseMood = "mid",
      customRoot?: string | null,
    ): Promise<RekordboxAnlzStatus> => {
      const ctx = session?.getExportContext();
      const rbRunning = isRekordboxAppRunning(resourcesRoot);
      if (!ctx?.audioFilePath) {
        const discovered = await discoverRekordboxAnlzRoots({ customRoot });
        return {
          engine: "anlz-scan",
          rekordboxRunning: rbRunning,
          found: false,
          libraryFound: discovered.existingDirs.length > 0,
          librarySource: discovered.source,
          masterDbPath: discovered.masterDbPath,
          searchedDir: discovered.existingDirs[0] ?? discovered.candidateDirs[0] ?? "",
          searchedDirs: discovered.candidateDirs,
          scannedTracks: 0,
          trackTitle: null,
          extPath: null,
          datPath: null,
          storedPath: null,
          matchType: null,
          duplicateCandidates: 0,
          hasRekordboxGrid: false,
          rekordboxBeatCount: 0,
          rekordboxBpm: null,
          existingMood: null,
          existingPhrases: [],
          plannedPhrases: [],
          plannedMood: mood,
          isMasked: false,
        };
      }

      // 1. Primary: strictly read-only Rekordbox 6/7 master.db lookup via native rbox-js
      const rboxResult = inspectTrackWithRbox({
        audioFilePath: ctx.audioFilePath,
        sections: snapshot.sections,
        fallbackBeats: ctx.beats,
        fallbackBpm: ctx.bpm,
        durationSec: ctx.durationSec,
        mood: mood === "high" ? 1 : 2,
        customRoot,
        resourcesRoot,
      });
      if (rboxResult) {
        return rboxResult;
      }

      // 2. Fallback: pure-TS USBANLZ scan (used for standalone USB exports without master.db or if rbox-js is unavailable)
      return inspectRekordboxTrack({
        audioFilePath: ctx.audioFilePath,
        sections: snapshot.sections,
        fallbackBeats: ctx.beats,
        fallbackBpm: ctx.bpm,
        durationSec: ctx.durationSec,
        mood: mood === "high" ? 1 : 2,
        customRoot,
        rekordboxRunning: rbRunning,
      });
    },
  );

  ipcMain.handle("rekordbox:choose-root", async (): Promise<string | null> => {
    if (!mainWindow) return null;
    const rboxDefault = getDefaultRboxBrowseDir(resourcesRoot);
    const discovered = await discoverRekordboxAnlzRoots();
    const defaultRoot = rboxDefault ?? discovered.existingDirs[0] ?? discovered.candidateDirs[0];
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "Select Rekordbox Database (master.db), PIONEER, or USBANLZ Folder",
      defaultPath: defaultRoot && existsSync(defaultRoot) ? defaultRoot : undefined,
      properties: ["openDirectory"],
    });
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });

  ipcMain.handle("rekordbox:library", async (_e, customRoot?: string | null): Promise<RekordboxLibrarySnapshot> => {
    return loadRekordboxLibrarySnapshot({ customRoot, resourcesRoot });
  });

  ipcMain.handle(
    "rekordbox:track-detail",
    async (_e, contentId: string, customRoot?: string | null): Promise<RekordboxLibraryTrackDetail> => {
      return inspectRekordboxLibraryTrackDetail({ contentId, customRoot, resourcesRoot });
    },
  );

  ipcMain.handle(
    "rekordbox:write-phrases",
    async (
      _e,
      snapshot: StandaloneExportSnapshot,
      mood: RekordboxPhraseMood,
      customRoot?: string | null,
    ): Promise<RekordboxPhraseExportResult> => {
      const ctx = session?.getExportContext();
      if (!ctx?.audioFilePath) throw new Error("No audio file is currently open.");

      if (isRekordboxAppRunning(resourcesRoot)) {
        throw new Error("Rekordbox 7 is currently running. Close Rekordbox 7 first, then click Refresh and commit again.");
      }

      const moodNum = mood === "high" ? 1 : 2;
      let extPath: string | null = null;
      let datPath: string | null = null;

      // Resolve exact target via read-only master.db first
      const rboxInspect = inspectTrackWithRbox({
        audioFilePath: ctx.audioFilePath,
        sections: snapshot.sections,
        fallbackBeats: ctx.beats,
        fallbackBpm: ctx.bpm,
        durationSec: ctx.durationSec,
        mood: moodNum,
        customRoot,
        resourcesRoot,
      });
      if (rboxInspect?.found && rboxInspect.extPath) {
        extPath = rboxInspect.extPath;
        datPath = rboxInspect.datPath;
      } else if (rboxInspect && !rboxInspect.found) {
        throw new Error(
          !rboxInspect.libraryFound
            ? `Rekordbox 7 master.db not found at ${rboxInspect.searchedDir}. Use 'Browse Folder…' to select your Rekordbox library folder.`
            : rboxInspect.trackTitle
              ? `Found "${rboxInspect.trackTitle}" in master.db, but its ANLZ0000.EXT file does not exist yet. Analyze the track in Rekordbox 7 first.`
              : `Track not found among ${rboxInspect.scannedTracks} tracks in Rekordbox master.db. Import and analyze the track in Rekordbox 7 first.`,
        );
      } else {
        // Fallback: pure-TS USBANLZ scan (USB export stick / no master.db)
        const discovered = await discoverRekordboxAnlzRoots({ customRoot });
        const roots = discovered.existingDirs.length > 0 ? discovered.existingDirs : discovered.candidateDirs;
        const scan = await scanTrackAnlzFiles(ctx.audioFilePath, roots, {
          durationSec: ctx.durationSec,
          bpm: ctx.bpm,
        });
        if (!scan.match) {
          throw new Error(
            discovered.existingDirs.length === 0
              ? "Could not locate your Rekordbox 7 library or USBANLZ folder. Use 'Browse Folder…' to select your Rekordbox database folder."
              : `Track not found among ${scan.scannedTracks} Rekordbox analysis entries. Import and analyze the track in Rekordbox 7 first.`,
          );
        }
        extPath = scan.match.extPath;
        datPath = scan.match.datPath;
      }

      const rboxRes = await commitPhrasesWithRbox({
        extPath,
        datPath,
        sections: snapshot.sections,
        fallbackBeats: ctx.beats,
        fallbackBpm: ctx.bpm,
        durationSec: ctx.durationSec,
        mood: moodNum,
        resourcesRoot,
      });

      const res =
        rboxRes ??
        (await writeRekordboxSongStructure({
          extPath,
          datPath,
          sections: snapshot.sections,
          fallbackBeats: ctx.beats,
          fallbackBpm: ctx.bpm,
          durationSec: ctx.durationSec,
          mood: moodNum,
        }));

      const gridNote = res.usedRekordboxGrid ? "aligned to Rekordbox beatgrid" : "aligned to detected beats";
      return {
        extPath: res.extPath,
        backupPath: res.backupPath,
        phraseCount: res.phraseCount,
        usedRekordboxGrid: res.usedRekordboxGrid,
        summary: `Committed ${res.phraseCount} Rekordbox 7 phrases (${gridNote}). Backup saved as .bak — reopen Rekordbox 7 to see them.`,
      };
    },
  );

  ipcMain.handle("shell:open-path", async (_e, targetPath: string) => {
    if (!targetPath) return;
    if (existsSync(targetPath)) {
      const s = await stat(targetPath).catch(() => null);
      if (s?.isDirectory()) await shell.openPath(targetPath);
      else shell.showItemInFolder(targetPath);
    }
  });

  ipcMain.handle("app:open-cache", async () => {
    const dir = getCacheDir();
    await mkdir(dir, { recursive: true });
    await shell.openPath(dir);
  });

  ipcMain.handle("app:clear-cache", async () => {
    const dir = getCacheDir();
    await session!.prepareForCacheChange();
    const clearedBytes = await clearStorageCache(dir);
    await session!.setStorageDir(dir);
    return {
      clearedBytes,
      settings: await readSettingsState(userDataDir, dir),
    };
  });

  // Also expose quick full-stems export helper if needed in future
  void exportAllFullStems;
}

app.whenReady().then(() => {
  void boot().catch((err) => {
    console.error("Failed to start Song Sections:", err);
    dialog.showErrorBox("Song Sections — Startup Error", err instanceof Error ? err.message : String(err));
    app.quit();
  });
});

app.on("window-all-closed", () => {
  app.quit();
});

app.on("before-quit", () => {
  void session?.dispose().catch(() => undefined);
  void mediaServer?.close().catch(() => undefined);
});
