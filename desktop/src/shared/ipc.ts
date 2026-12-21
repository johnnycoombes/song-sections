import type { Section } from "../../../src/core/types.js";
import type {
  DialogMode,
  DialogPayload,
  DialogResult,
  SendSource,
  SendTarget,
  SendUnit,
  StructurePrefs,
} from "../../../src/dialog/protocol.js";
import type { StemName } from "../../../src/structure/contract.js";
import type { BeatgridOverride } from "./beatgrid.js";

export type { BeatgridOverride };

export type MarkerFormat = "csv" | "json" | "audacity" | "reaper" | "cue" | "rekordbox";

export const ALL_MARKER_FORMATS: readonly MarkerFormat[] = ["csv", "json", "audacity", "reaper", "cue", "rekordbox"];

export type RekordboxPhraseMood = "mid" | "high";

export type RekordboxLibrarySource = "options.json" | "rekordbox3.settings" | "default" | "custom" | "none";

export interface RekordboxPhrasePreviewItem {
  index: number;
  beat: number;
  timeSec: number;
  label: string;
  sourceLabel?: string;
}

export type RekordboxBackendEngine = "rbox-masterdb" | "anlz-scan";

export interface RekordboxAnlzStatus {
  engine: RekordboxBackendEngine;
  rekordboxRunning: boolean;
  found: boolean;
  libraryFound: boolean;
  librarySource: RekordboxLibrarySource;
  masterDbPath: string | null;
  searchedDir: string;
  searchedDirs: string[];
  scannedTracks: number;
  trackTitle: string | null;
  extPath: string | null;
  datPath: string | null;
  storedPath: string | null;
  matchType: "masterdb-path" | "full-path" | "filename" | null;
  duplicateCandidates: number;
  hasRekordboxGrid: boolean;
  rekordboxBeatCount: number;
  rekordboxBpm: number | null;
  existingMood: "high" | "mid" | "low" | null;
  existingPhrases: RekordboxPhrasePreviewItem[];
  plannedPhrases: RekordboxPhrasePreviewItem[];
  plannedMood: RekordboxPhraseMood;
  isMasked: boolean;
}

export interface RekordboxPhraseExportResult {
  extPath: string;
  backupPath: string;
  phraseCount: number;
  usedRekordboxGrid: boolean;
  summary: string;
}

export interface RekordboxPlaylistItem {
  id: string;
  name: string;
  isFolder: boolean;
  isSmart: boolean;
  depth: number;
  trackIds: string[];
}

export interface RekordboxLibraryTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  genre: string;
  bpm: number | null;
  key: string | null;
  durationSec: number | null;
  path: string;
  localFileExists: boolean;
  hasAnalysis: boolean;
  hotCueCount: number;
  memoryCueCount: number;
}

export interface RekordboxLibraryCue {
  slot: string; // "A".."H" or "Memory"
  isHotCue: boolean;
  timeSec: number;
  endTimeSec: number | null;
  comment: string;
}

export interface RekordboxLibrarySnapshot {
  available: boolean;
  rekordboxRunning: boolean;
  source: RekordboxLibrarySource;
  dbPath: string | null;
  error: string | null;
  tracks: RekordboxLibraryTrack[];
  playlists: RekordboxPlaylistItem[];
}

export interface RekordboxLibraryTrackDetail {
  contentId: string;
  found: boolean;
  extPath: string | null;
  datPath: string | null;
  hasRekordboxGrid: boolean;
  rekordboxBeatCount: number;
  rekordboxBpm: number | null;
  phraseMood: "high" | "mid" | "low" | null;
  phrases: RekordboxPhrasePreviewItem[];
  cues: RekordboxLibraryCue[];
}

export interface RecentFile {
  path: string;
  name: string;
  openedAt: number;
}

export interface ModelsStatus {
  installed: boolean;
  supported: boolean;
  reason: string | null;
  downloadBytes: number;
  diskBytes: number;
  storageDir: string;
}

export interface ProgressEvent {
  title: string;
  text: string;
  percent: number;
  cancellable: boolean;
}

export interface SessionPayload {
  /** Unique ID per opened file + mode, used to remount the Svelte view cleanly. */
  sessionKey: string;
  filePath: string;
  trackName: string;
  payload: DialogPayload;
  hasStems: boolean;
  bpm: number | null;
  beats?: number[];
  downbeats?: number[];
  beatgridOverride?: BeatgridOverride | null;
}

/** Snapshot of the user's current edits passed to the Export modal or quick-export actions. */
export interface StandaloneExportSnapshot {
  mode: DialogMode;
  sections: Section[];
  /** When Slice by is a stem pattern lane, its slices; undefined when slicing by Sections. */
  pieces?: Section[];
  sliceBy?: "sections" | StemName;
  /** Per-stem slices when Structure stems & pattern lanes are present. */
  stems?: Record<StemName, Section[]>;
  keyInNames: boolean;
  prefs?: StructurePrefs;
}

export type AbletonLayout = "both" | "arrangement" | "session";
export type AbletonVersion = "live12" | "live11";

export interface AbletonExportOptions {
  snapshot: StandaloneExportSnapshot;
  layout: AbletonLayout;
  includeMix: boolean;
  includeStems: boolean;
  liveVersion: AbletonVersion;
  keyInNames: boolean;
}

export interface BatchExportOptions {
  snapshot: StandaloneExportSnapshot;
  exportMixSlices: boolean;
  exportFullStems: boolean;
  exportStemSlices: boolean;
  markerFormats: MarkerFormat[];
  keyInNames: boolean;
}

export interface QuickExportRequest {
  target: SendTarget;
  source: SendSource;
  index: number;
  sections: Section[];
  unit?: SendUnit;
  stems?: Record<StemName, Section[]>;
  keyInNames: boolean;
  prefs?: StructurePrefs;
}

export interface ExportResult {
  cancelled?: boolean;
  outputPath: string;
  isDirectory: boolean;
  fileCount: number;
  summary: string;
}

export interface StorageUsage {
  cacheBytes: number;
  stemsBytes: number;
  modelsBytes: number;
  totalBytes: number;
}

export interface SettingsState {
  cacheDir: string;
  defaultCacheDir: string;
  isCustom: boolean;
  usage: StorageUsage;
}

export interface SetCacheDirResult {
  settings: SettingsState;
  models: ModelsStatus;
  movedDirs: string[];
}

export interface AppInitState {
  version: string;
  recentFiles: RecentFile[];
  models: ModelsStatus;
  settings: SettingsState;
  initialFile: string | null;
}

/** Preload bridge exposed on window.songSections. */
export interface DesktopApi {
  getInitState(): Promise<AppInitState>;
  getSettings(): Promise<SettingsState>;
  chooseCacheFolderDialog(): Promise<string | null>;
  setCacheFolder(folderPath: string | null, moveExisting: boolean): Promise<SetCacheDirResult>;
  openFileDialog(): Promise<string | null>;
  openFile(filePath: string): Promise<SessionPayload | null>;
  cancelOperation(): Promise<void>;
  switchMode(mode: DialogMode, opts?: { download?: boolean; prefs?: StructurePrefs; keyInNames?: boolean }): Promise<SessionPayload | null>;
  reanalyse(prefs?: StructurePrefs, keyInNames?: boolean): Promise<SessionPayload | null>;
  applyBeatgrid(override: BeatgridOverride | null): Promise<SessionPayload | null>;
  downloadModels(): Promise<ModelsStatus>;
  quickExport(req: QuickExportRequest): Promise<ExportResult>;
  batchExport(opts: BatchExportOptions): Promise<ExportResult>;
  exportAbletonProject(opts: AbletonExportOptions): Promise<ExportResult>;
  exportMarkers(snapshot: StandaloneExportSnapshot, format: MarkerFormat | "all"): Promise<ExportResult>;
  findRekordboxAnlz(
    snapshot: StandaloneExportSnapshot,
    mood: RekordboxPhraseMood,
    customRoot?: string | null,
  ): Promise<RekordboxAnlzStatus>;
  chooseRekordboxAnlzRoot(): Promise<string | null>;
  loadRekordboxLibrary(customRoot?: string | null): Promise<RekordboxLibrarySnapshot>;
  getRekordboxTrackDetail(contentId: string, customRoot?: string | null): Promise<RekordboxLibraryTrackDetail>;
  writeRekordboxPhrases(
    snapshot: StandaloneExportSnapshot,
    mood: RekordboxPhraseMood,
    customRoot?: string | null,
  ): Promise<RekordboxPhraseExportResult>;
  openPathInExplorer(targetPath: string): Promise<void>;
  openCacheFolder(): Promise<void>;
  clearCache(): Promise<{ clearedBytes: number; settings: SettingsState }>;
  getPathForFile(file: File): string;
  onProgress(cb: (p: ProgressEvent | null) => void): () => void;
  onError(cb: (message: string) => void): () => void;
  onOpenFileRequest(cb: (filePath: string) => void): () => void;
  onMenuAction(
    cb: (action: "open" | "export" | "export-markers" | "export-ableton" | "beatgrid-editor" | "settings" | "rekordbox-library") => void,
  ): () => void;
  /** Invoked by main process if FFmpeg is unavailable and Web Audio fallback decoding is requested. */
  onDecodeRequest(cb: (req: { uploadUrl: string; fileUrl: string }) => void): () => void;
  notifyDecodeComplete(uploadId: string, error?: string): void;
  handleDialogResult?: (r: DialogResult) => void;
}
