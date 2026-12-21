import { contextBridge, ipcRenderer, webUtils } from "electron";
import type {
  AbletonExportOptions,
  AppInitState,
  BatchExportOptions,
  BeatgridOverride,
  DesktopApi,
  ExportResult,
  MarkerFormat,
  ModelsStatus,
  ProgressEvent,
  QuickExportRequest,
  RekordboxAnlzStatus,
  RekordboxLibrarySnapshot,
  RekordboxLibraryTrackDetail,
  RekordboxPhraseExportResult,
  RekordboxPhraseMood,
  SessionPayload,
  SetCacheDirResult,
  SettingsState,
  StandaloneExportSnapshot,
} from "../shared/ipc.js";
import type { DialogMode, StructurePrefs } from "../../../src/dialog/protocol.js";

const api: DesktopApi = {
  getInitState: () => ipcRenderer.invoke("app:init") as Promise<AppInitState>,
  getSettings: () => ipcRenderer.invoke("settings:get") as Promise<SettingsState>,
  chooseCacheFolderDialog: () => ipcRenderer.invoke("settings:choose-cache-folder") as Promise<string | null>,
  setCacheFolder: (folderPath: string | null, moveExisting: boolean) =>
    ipcRenderer.invoke("settings:set-cache-folder", folderPath, moveExisting) as Promise<SetCacheDirResult>,
  openFileDialog: () => ipcRenderer.invoke("file:dialog") as Promise<string | null>,
  openFile: (filePath: string) => ipcRenderer.invoke("file:open", filePath) as Promise<SessionPayload | null>,
  cancelOperation: () => ipcRenderer.invoke("op:cancel") as Promise<void>,
  switchMode: (mode: DialogMode, opts?: { download?: boolean; prefs?: StructurePrefs; keyInNames?: boolean }) =>
    ipcRenderer.invoke("mode:switch", mode, opts) as Promise<SessionPayload | null>,
  reanalyse: (prefs?: StructurePrefs, keyInNames?: boolean) =>
    ipcRenderer.invoke("mode:reanalyse", prefs, keyInNames) as Promise<SessionPayload | null>,
  applyBeatgrid: (override: BeatgridOverride | null) =>
    ipcRenderer.invoke("beatgrid:apply", override) as Promise<SessionPayload | null>,
  downloadModels: () => ipcRenderer.invoke("models:download") as Promise<ModelsStatus>,
  quickExport: (req: QuickExportRequest) => ipcRenderer.invoke("export:quick", req) as Promise<ExportResult>,
  batchExport: (opts: BatchExportOptions) => ipcRenderer.invoke("export:batch", opts) as Promise<ExportResult>,
  exportAbletonProject: (opts: AbletonExportOptions) => ipcRenderer.invoke("export:ableton", opts) as Promise<ExportResult>,
  exportMarkers: (snapshot: StandaloneExportSnapshot, format: MarkerFormat | "all") =>
    ipcRenderer.invoke("export:markers", snapshot, format) as Promise<ExportResult>,
  findRekordboxAnlz: (snapshot: StandaloneExportSnapshot, mood: RekordboxPhraseMood, customRoot?: string | null) =>
    ipcRenderer.invoke("rekordbox:find-anlz", snapshot, mood, customRoot) as Promise<RekordboxAnlzStatus>,
  chooseRekordboxAnlzRoot: () => ipcRenderer.invoke("rekordbox:choose-root") as Promise<string | null>,
  loadRekordboxLibrary: (customRoot?: string | null) =>
    ipcRenderer.invoke("rekordbox:library", customRoot) as Promise<RekordboxLibrarySnapshot>,
  getRekordboxTrackDetail: (contentId: string, customRoot?: string | null) =>
    ipcRenderer.invoke("rekordbox:track-detail", contentId, customRoot) as Promise<RekordboxLibraryTrackDetail>,
  writeRekordboxPhrases: (snapshot: StandaloneExportSnapshot, mood: RekordboxPhraseMood, customRoot?: string | null) =>
    ipcRenderer.invoke("rekordbox:write-phrases", snapshot, mood, customRoot) as Promise<RekordboxPhraseExportResult>,
  openPathInExplorer: (targetPath: string) => ipcRenderer.invoke("shell:open-path", targetPath) as Promise<void>,
  openCacheFolder: () => ipcRenderer.invoke("app:open-cache") as Promise<void>,
  clearCache: () => ipcRenderer.invoke("app:clear-cache") as Promise<{ clearedBytes: number; settings: SettingsState }>,
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return (file as unknown as { path?: string }).path ?? "";
    }
  },
  onProgress(cb) {
    const listener = (_e: Electron.IpcRendererEvent, p: ProgressEvent | null) => cb(p);
    ipcRenderer.on("op:progress", listener);
    return () => ipcRenderer.removeListener("op:progress", listener);
  },
  onError(cb) {
    const listener = (_e: Electron.IpcRendererEvent, msg: string) => cb(msg);
    ipcRenderer.on("app:error", listener);
    return () => ipcRenderer.removeListener("app:error", listener);
  },
  onOpenFileRequest(cb) {
    const listener = (_e: Electron.IpcRendererEvent, filePath: string) => cb(filePath);
    ipcRenderer.on("file:open-request", listener);
    return () => ipcRenderer.removeListener("file:open-request", listener);
  },
  onMenuAction(cb) {
    const listener = (
      _e: Electron.IpcRendererEvent,
      action: "open" | "export" | "export-markers" | "export-ableton" | "beatgrid-editor" | "settings" | "rekordbox-library",
    ) => cb(action);
    ipcRenderer.on("menu:action", listener);
    return () => ipcRenderer.removeListener("menu:action", listener);
  },
  onDecodeRequest(cb) {
    const listener = (_e: Electron.IpcRendererEvent, req: { uploadUrl: string; fileUrl: string }) => cb(req);
    ipcRenderer.on("audio:decode-request", listener);
    return () => ipcRenderer.removeListener("audio:decode-request", listener);
  },
  notifyDecodeComplete(uploadId: string, error?: string) {
    ipcRenderer.send("audio:decode-done", { uploadId, error });
  },
};

contextBridge.exposeInMainWorld("songSections", api);
