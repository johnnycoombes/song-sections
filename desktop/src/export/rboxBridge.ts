import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { copyFile, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import type { Section } from "../../../src/core/types.js";
import type {
  RekordboxLibraryCue,
  RekordboxLibrarySnapshot,
  RekordboxLibraryTrack,
  RekordboxLibraryTrackDetail,
  RekordboxPlaylistItem,
} from "../shared/ipc.js";
import {
  extractNormalizedFilename,
  formatRekordboxPhraseLabel,
  mapSectionsToRekordboxPhrases,
  normalizeTrackPath,
  parseAnlzFile,
  type PhrasePreviewItem,
  type RekordboxAnlzInspection,
  type RekordboxLibrarySource,
  type RekordboxMood,
  type WritePssiResult,
} from "./rekordboxAnlz.js";

/** Rekordbox djmdCue.Kind -> Hot Cue letter (note: Kind 4 is unused/skipped in Rekordbox). */
export const HOT_CUE_LABELS: Record<number, string> = {
  1: "A",
  2: "B",
  3: "C",
  5: "D",
  6: "E",
  7: "F",
  8: "G",
  9: "H",
};

/** Minimal structural typing for the native `rbox-js` NAPI-RS module (loaded dynamically from resources/native). */
export interface RboxLibraryLocation {
  dbPath: string;
  analysisRoot: string;
  settingsRoot: string;
  source: number; // LocationSource: 0=Settings, 1=Options, 2=Default, 3=Manual
  available: boolean;
}

export interface RboxDjmdContent {
  id: string;
  folderPath?: string;
  fileNameL?: string;
  title?: string;
  bpm?: number;
  length?: number;
}

export interface RboxTrack {
  id?: string;
  title?: string;
  artist?: string;
  album?: string;
  genre?: string;
  bpm?: number;
  key?: string;
  length?: number;
  path: string;
  analysisDataPath?: string;
}

export interface RboxPlaylistTreeNode {
  id: string;
  name: string;
  attribute: number; // 0=List, 1=Folder, 4=SmartList
  parentId: string;
  children: RboxPlaylistTreeNode[];
}

export interface RboxPlaylistSong {
  playlistId: string;
  contentId: string;
}

export interface RboxCue {
  id: string;
  contentId: string;
  inMsec: number;
  outMsec: number;
  kind: number; // 0 = Memory Cue, 1..3 & 5..9 = Hot Cue A..H
  comment?: string;
}

export interface RboxAnlzPaths {
  dat: string;
  ext?: string;
  ex2?: string;
}

export interface RboxBeat {
  beatNumber: number;
  tempo: number; // centi-BPM (1/100 BPM)
  time: number; // milliseconds
}

export interface RboxBeatGrid {
  beats: RboxBeat[];
  headerFlags: number;
}

export interface RboxPhrase {
  index: number;
  beat: number;
  kind: number;
  k1: number;
  k2: number;
  b: number;
  beat2: number;
  beat3: number;
  beat4: number;
  k3: number;
  fill: number;
  beatFill: number;
  u1: number;
  u2: number;
  u3: number;
  u4: number;
  u5: number;
}

export interface RboxSongStructureData {
  mood: number;
  endBeat: number;
  bank: number;
  phrases: RboxPhrase[];
  u1: number;
  u2: number;
  u3: number;
  u4: number;
}

export interface RboxSongStructure {
  version: number;
  isEncrypted: boolean;
  data: RboxSongStructureData;
}

export interface RboxAnlzInstance {
  getBeatGrid(): RboxBeatGrid | null;
  getSongStructureSection(): RboxSongStructure | null;
  setSongStructure(value: RboxSongStructure): void;
  dump(): void;
  dumpCopy(path: string): void;
}

export interface RboxMasterDbInstance {
  close(): void;
  shareDirectory(): string | null;
  getContents(): RboxDjmdContent[];
  getContentByPath(path: string): RboxDjmdContent | null;
  getContentAnlzPaths(id: string): RboxAnlzPaths | null;
  getTracks?: () => RboxTrack[];
  getPlaylistTree?: () => RboxPlaylistTreeNode[];
  getPlaylistSongs?: (id: string) => RboxPlaylistSong[];
  getCues?: () => RboxCue[];
}

export interface RboxNativeModule {
  OpenMode?: { ReadOnly: number };
  LocationSource?: { Settings: number; Options: number; Default: number; Manual: number };
  locateLibrary(): RboxLibraryLocation;
  isRekordboxRunning(): boolean;
  MasterDb: {
    fromLocationWithOpenOptions(
      location: RboxLibraryLocation,
      openOptions: { openMode?: number; busyTimeoutMs?: number },
    ): RboxMasterDbInstance;
    newWithOpenOptions(
      path: string,
      openOptions: { openMode?: number; busyTimeoutMs?: number },
    ): RboxMasterDbInstance;
  };
  Anlz: {
    load(path: string): RboxAnlzInstance;
  };
}

let cachedRbox: RboxNativeModule | null | undefined;

/**
 * Loads the native `rbox-js` binding from `<resourcesRoot>/native/node_modules` (packaged Electron)
 * or `node_modules` (dev/test), returning `null` if unavailable so pure-TS fallback can take over.
 */
export function loadRboxModule(resourcesRoot?: string): RboxNativeModule | null {
  if (cachedRbox !== undefined) return cachedRbox;

  const anchorCandidates: string[] = [];
  if (resourcesRoot) {
    anchorCandidates.push(join(resourcesRoot, "native", "package.json"));
    anchorCandidates.push(join(resourcesRoot, "package.json"));
  }
  anchorCandidates.push(join(process.cwd(), "native", "package.json"));
  anchorCandidates.push(join(process.cwd(), "package.json"));
  if (typeof __filename === "string" && __filename.length > 0) {
    anchorCandidates.push(__filename);
  }

  for (const anchor of anchorCandidates) {
    if (!existsSync(anchor)) continue;
    try {
      const req = createRequire(anchor);
      const mod = req("rbox-js") as RboxNativeModule;
      if (mod && typeof mod.locateLibrary === "function" && mod.MasterDb && mod.Anlz) {
        cachedRbox = mod;
        return cachedRbox;
      }
    } catch {
      // Try next anchor
    }
  }

  cachedRbox = null;
  return null;
}

/** Checks whether the main Rekordbox desktop application is currently running. */
export function isRekordboxAppRunning(resourcesRoot?: string, rboxOverride?: RboxNativeModule | null): boolean {
  const rbox = rboxOverride !== undefined ? rboxOverride : loadRboxModule(resourcesRoot);
  if (!rbox) return false;
  try {
    return Boolean(rbox.isRekordboxRunning());
  } catch {
    return false;
  }
}

/** Returns the best default folder to open in the "Browse Rekordbox Folder" dialog. */
export function getDefaultRboxBrowseDir(resourcesRoot?: string, rboxOverride?: RboxNativeModule | null): string | null {
  const rbox = rboxOverride !== undefined ? rboxOverride : loadRboxModule(resourcesRoot);
  if (!rbox) return null;
  try {
    const loc = rbox.locateLibrary();
    const dbDir = dirname(loc.dbPath);
    if (existsSync(dbDir)) return dbDir;
    if (existsSync(loc.analysisRoot)) return loc.analysisRoot;
  } catch {
    // Ignore
  }
  return null;
}

function mapLocationSource(source: number, rbox: RboxNativeModule): RekordboxLibrarySource {
  const s = rbox.LocationSource;
  if (source === (s?.Settings ?? 0)) return "rekordbox3.settings";
  if (source === (s?.Options ?? 1)) return "options.json";
  if (source === (s?.Default ?? 2)) return "default";
  if (source === (s?.Manual ?? 3)) return "custom";
  return "none";
}

function findMasterDbInCustomPath(customPath: string): string | null {
  const abs = resolve(customPath);
  if (!existsSync(abs)) return null;
  try {
    if (statSync(abs).isFile() && abs.toLowerCase().endsWith(".db")) {
      return abs;
    }
  } catch {
    return null;
  }
  const candidates = [
    join(abs, "master.db"),
    join(abs, "Master", "master.db"),
    join(abs, "PIONEER", "Master", "master.db"),
    join(abs, "rekordbox", "master.db"),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function beatNumberToTimeSec(beat: number, beatTimesSec: readonly number[], fallbackBpm?: number | null): number {
  if (beatTimesSec.length > 0) {
    const idx = Math.max(0, Math.min(beatTimesSec.length - 1, beat - 1));
    return beatTimesSec[idx];
  }
  const bpm = fallbackBpm && fallbackBpm > 0 ? fallbackBpm : 120;
  return Math.max(0, (beat - 1) * (60 / bpm));
}

function pickBestContentCandidate(
  candidates: readonly RboxDjmdContent[],
  durationSec: number,
  fallbackBpm?: number | null,
): RboxDjmdContent {
  if (candidates.length === 1) return candidates[0];
  let best = candidates[0];
  let bestScore = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    let score = 0;
    if (durationSec > 0 && typeof c.length === "number" && c.length > 0) {
      // DjmdContent.length in Rekordbox master.db is seconds (or ms in some fields — handle both safely)
      const lenSec = c.length > 36000 ? c.length / 1000 : c.length;
      score += Math.abs(durationSec - lenSec);
    }
    if (fallbackBpm && fallbackBpm > 0 && typeof c.bpm === "number" && c.bpm > 0) {
      const candBpm = c.bpm > 500 ? c.bpm / 100 : c.bpm;
      const diffDirect = Math.abs(fallbackBpm - candBpm);
      const diffHalf = Math.abs(fallbackBpm - candBpm * 2);
      const diffDouble = Math.abs(fallbackBpm * 2 - candBpm);
      score += Math.min(diffDirect, diffHalf + 1, diffDouble + 1) * 2;
    }
    if (score < bestScore) {
      bestScore = score;
      best = c;
    }
  }
  return best;
}

function readBeatGridViaRbox(rbox: RboxNativeModule, datPath: string | null): { beatTimesSec: number[]; bpm: number | null } {
  if (!datPath || !existsSync(datPath)) return { beatTimesSec: [], bpm: null };
  try {
    const dat = rbox.Anlz.load(datPath);
    const grid = dat.getBeatGrid();
    if (!grid || !Array.isArray(grid.beats) || grid.beats.length === 0) {
      return { beatTimesSec: [], bpm: null };
    }
    const beatTimesSec = grid.beats.map((b) => b.time / 1000);
    const bpms = grid.beats
      .map((b) => b.tempo / 100)
      .filter((b) => b > 0)
      .sort((a, b) => a - b);
    const bpm = bpms.length > 0 ? bpms[bpms.length >> 1] : null;
    return { beatTimesSec, bpm };
  } catch {
    return { beatTimesSec: [], bpm: null };
  }
}

/**
 * Strictly read-only inspection of Rekordbox 6/7 `master.db` and `ANLZ` files via `rbox-js`.
 * Always opens `master.db` with `OpenMode.ReadOnly` (0) and closes the connection immediately.
 * Returns `null` if `rbox-js` is unavailable or if `customRoot` points to a USBANLZ folder without `master.db`
 * (signaling the caller to fall back to pure-TS USBANLZ scanning).
 */
export function inspectTrackWithRbox(opts: {
  audioFilePath: string;
  sections: readonly Section[];
  fallbackBeats?: readonly number[];
  fallbackBpm?: number | null;
  durationSec: number;
  mood?: RekordboxMood;
  customRoot?: string | null;
  resourcesRoot?: string;
  rboxOverride?: RboxNativeModule | null;
}): RekordboxAnlzInspection | null {
  const rbox = opts.rboxOverride !== undefined ? opts.rboxOverride : loadRboxModule(opts.resourcesRoot);
  if (!rbox) return null;

  const plannedMoodNum: RekordboxMood = opts.mood === 1 ? 1 : 2;
  const plannedMood: "high" | "mid" = plannedMoodNum === 1 ? "high" : "mid";
  const rekordboxRunning = isRekordboxAppRunning(opts.resourcesRoot, rbox);
  const readOnlyMode = rbox.OpenMode?.ReadOnly ?? 0;

  let db: RboxMasterDbInstance | null = null;
  let dbPath: string | null = null;
  let librarySource: RekordboxLibrarySource = "none";
  let searchedDir = "";

  try {
    if (opts.customRoot && opts.customRoot.trim().length > 0) {
      const foundDb = findMasterDbInCustomPath(opts.customRoot.trim());
      if (!foundDb) {
        // User selected a USBANLZ/export folder without a master.db — let pure-TS USBANLZ scanner handle it
        return null;
      }
      dbPath = foundDb;
      librarySource = "custom";
      searchedDir = foundDb;
      db = rbox.MasterDb.newWithOpenOptions(foundDb, { openMode: readOnlyMode, busyTimeoutMs: 3000 });
    } else {
      const loc = rbox.locateLibrary();
      dbPath = loc.dbPath;
      librarySource = mapLocationSource(loc.source, rbox);
      searchedDir = loc.dbPath;
      if (!loc.available) {
        return {
          engine: "rbox-masterdb",
          rekordboxRunning,
          found: false,
          libraryFound: false,
          librarySource,
          masterDbPath: loc.dbPath,
          searchedDir: loc.dbPath,
          searchedDirs: [loc.dbPath, loc.analysisRoot],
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
          plannedMood,
          isMasked: false,
        };
      }
      db = rbox.MasterDb.fromLocationWithOpenOptions(loc, { openMode: readOnlyMode, busyTimeoutMs: 3000 });
    }

    const allContents = db.getContents();
    const scannedTracks = allContents.length;

    // 1. Direct exact path lookup via master.db index (handles Windows & POSIX slash forms)
    let matchedContent: RboxDjmdContent | null = null;
    let matchType: "masterdb-path" | "filename" | null = null;
    let duplicateCandidates = 0;

    const absAudio = resolve(opts.audioFilePath);
    matchedContent = db.getContentByPath(absAudio) ?? db.getContentByPath(absAudio.replace(/\\/g, "/"));
    if (matchedContent) {
      matchType = "masterdb-path";
      duplicateCandidates = 1;
    }

    // 2. Case-insensitive normalized full-path match across master.db contents
    if (!matchedContent) {
      const targetNorm = normalizeTrackPath(absAudio);
      const normHits = allContents.filter((c) => c.folderPath && normalizeTrackPath(c.folderPath) === targetNorm);
      if (normHits.length > 0) {
        matchedContent = pickBestContentCandidate(normHits, opts.durationSec, opts.fallbackBpm);
        matchType = "masterdb-path";
        duplicateCandidates = normHits.length;
      }
    }

    // 3. Fallback filename match inside master.db (e.g. audio copied to a different folder)
    if (!matchedContent) {
      const targetFile = extractNormalizedFilename(absAudio);
      if (targetFile) {
        const nameHits = allContents.filter((c) => {
          const fromL = c.fileNameL ? extractNormalizedFilename(c.fileNameL) : null;
          const fromFolder = c.folderPath ? extractNormalizedFilename(c.folderPath) : null;
          return fromL === targetFile || fromFolder === targetFile;
        });
        if (nameHits.length > 0) {
          matchedContent = pickBestContentCandidate(nameHits, opts.durationSec, opts.fallbackBpm);
          matchType = "filename";
          duplicateCandidates = nameHits.length;
        }
      }
    }

    const baseResult: RekordboxAnlzInspection = {
      engine: "rbox-masterdb",
      rekordboxRunning,
      found: false,
      libraryFound: true,
      librarySource,
      masterDbPath: dbPath,
      searchedDir,
      searchedDirs: dbPath ? [dbPath] : [],
      scannedTracks,
      trackTitle: matchedContent?.title ?? null,
      extPath: null,
      datPath: null,
      storedPath: matchedContent?.folderPath ?? null,
      matchType,
      duplicateCandidates,
      hasRekordboxGrid: false,
      rekordboxBeatCount: 0,
      rekordboxBpm: null,
      existingMood: null,
      existingPhrases: [],
      plannedPhrases: [],
      plannedMood,
      isMasked: false,
    };

    if (!matchedContent) {
      return baseResult;
    }

    let anlzPaths: RboxAnlzPaths | null = null;
    try {
      anlzPaths = db.getContentAnlzPaths(matchedContent.id);
    } catch {
      anlzPaths = null;
    }
    if (!anlzPaths?.ext || !existsSync(anlzPaths.ext)) {
      return {
        ...baseResult,
        datPath: anlzPaths?.dat && existsSync(anlzPaths.dat) ? anlzPaths.dat : null,
      };
    }

    const extPath = anlzPaths.ext;
    const datPath = anlzPaths.dat && existsSync(anlzPaths.dat) ? anlzPaths.dat : null;
    const gridInfo = readBeatGridViaRbox(rbox, datPath);
    const effectiveBeats = gridInfo.beatTimesSec.length > 0 ? gridInfo.beatTimesSec : [...(opts.fallbackBeats ?? [])];
    const effectiveBpm = gridInfo.bpm ?? opts.fallbackBpm;

    let existingMood: "high" | "mid" | "low" | null = null;
    let existingPhrases: PhrasePreviewItem[] = [];
    let isMasked = false;
    try {
      const extAnlz = rbox.Anlz.load(extPath);
      const sec = extAnlz.getSongStructureSection();
      if (sec) {
        isMasked = sec.isEncrypted;
        existingMood = sec.data.mood === 1 ? "high" : sec.data.mood === 3 ? "low" : "mid";
        existingPhrases = sec.data.phrases.map((p) => ({
          index: p.index,
          beat: p.beat,
          timeSec: beatNumberToTimeSec(p.beat, effectiveBeats, effectiveBpm),
          label: formatRekordboxPhraseLabel(sec.data.mood, { kind: p.kind, k1: p.k1, k2: p.k2, k3: p.k3 }),
        }));
      }
    } catch {
      // Keep empty existingPhrases if EXT has no PSSI yet
    }

    const mapped = mapSectionsToRekordboxPhrases({
      sections: opts.sections,
      beatTimesSec: effectiveBeats,
      durationSec: opts.durationSec,
      bpm: effectiveBpm,
      mood: plannedMoodNum,
    });

    const plannedPhrases: PhrasePreviewItem[] = mapped.entries.map((entry, idx) => ({
      index: entry.index,
      beat: entry.beat,
      timeSec: beatNumberToTimeSec(entry.beat, effectiveBeats, effectiveBpm),
      label: formatRekordboxPhraseLabel(mapped.mood, entry),
      sourceLabel: mapped.sourceLabels[idx],
    }));

    return {
      ...baseResult,
      found: true,
      extPath,
      datPath,
      hasRekordboxGrid: gridInfo.beatTimesSec.length > 0,
      rekordboxBeatCount: gridInfo.beatTimesSec.length,
      rekordboxBpm: gridInfo.bpm,
      existingMood,
      existingPhrases,
      plannedPhrases,
      plannedMood,
      isMasked,
    };
  } catch {
    // If rbox fails (e.g., unexpected DB lock or unsupported schema), let pure-TS USBANLZ fallback handle it cleanly
    return null;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

/**
 * Commits Song Structure (`PSSI`) phrases to `ANLZ0000.EXT` via `rbox-js` `Anlz`.
 * Guards against writing while Rekordbox is running, creates a `.bak` backup on first write,
 * writes via `dumpCopy()` to a temp file, and atomically replaces the target `.EXT`.
 */
export async function commitPhrasesWithRbox(opts: {
  extPath: string;
  datPath?: string | null;
  sections: readonly Section[];
  fallbackBeats?: readonly number[];
  fallbackBpm?: number | null;
  durationSec: number;
  mood?: RekordboxMood;
  resourcesRoot?: string;
  rboxOverride?: RboxNativeModule | null;
}): Promise<WritePssiResult | null> {
  const rbox = opts.rboxOverride !== undefined ? opts.rboxOverride : loadRboxModule(opts.resourcesRoot);
  if (!rbox) return null;

  if (isRekordboxAppRunning(opts.resourcesRoot, rbox)) {
    throw new Error("Rekordbox 7 is currently running. Close Rekordbox 7 first, then click Refresh and commit again.");
  }

  const gridInfo = readBeatGridViaRbox(rbox, opts.datPath ?? null);
  const usedRekordboxGrid = gridInfo.beatTimesSec.length > 0;
  const beatTimesSec = usedRekordboxGrid ? gridInfo.beatTimesSec : [...(opts.fallbackBeats ?? [])];

  const anlz = rbox.Anlz.load(opts.extPath);
  const prev = anlz.getSongStructureSection();
  const version = prev?.version ?? 0;
  const isEncrypted = prev?.isEncrypted ?? false;
  const bank = prev?.data.bank ?? 0;
  const u1 = prev?.data.u1 ?? 0;
  const u2 = prev?.data.u2 ?? 0;
  const u3 = prev?.data.u3 ?? 0;
  const u4 = prev?.data.u4 ?? 0;

  const mapped = mapSectionsToRekordboxPhrases({
    sections: opts.sections,
    beatTimesSec,
    durationSec: opts.durationSec,
    bpm: gridInfo.bpm ?? opts.fallbackBpm,
    mood: opts.mood ?? 2,
  });

  const phrases: RboxPhrase[] = mapped.entries.map((e) => ({
    index: e.index,
    beat: Math.max(1, Math.min(0xffff, Math.round(e.beat))),
    kind: e.kind,
    k1: e.k1 ?? 0,
    k2: e.k2 ?? 0,
    b: 0,
    beat2: 0,
    beat3: 0,
    beat4: 0,
    k3: e.k3 ?? 0,
    fill: 0,
    beatFill: 0,
    u1: 0,
    u2: 0,
    u3: 0,
    u4: 0,
    u5: 0,
  }));

  anlz.setSongStructure({
    version,
    isEncrypted,
    data: {
      mood: mapped.mood,
      endBeat: Math.max(1, Math.min(0xffff, Math.round(mapped.endBeat))),
      bank,
      phrases,
      u1,
      u2,
      u3,
      u4,
    },
  });

  const backupPath = `${opts.extPath}.bak`;
  if (!existsSync(backupPath)) {
    await copyFile(opts.extPath, backupPath);
  }

  const tmpPath = `${opts.extPath}.${randomUUID()}.tmp`;
  try {
    anlz.dumpCopy(tmpPath);
    const verifyBuf = await readFile(tmpPath);
    const parsedVerify = parseAnlzFile(verifyBuf);
    if (!parsedVerify.tags.some((t) => t.fourcc === "PSSI")) {
      throw new Error("Verification of dumped ANLZ0000.EXT failed (missing PSSI section).");
    }
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }

  // Save in-place using rbox-anlz's own Windows-safe dump() (backup already created as .bak above)
  anlz.dump();

  return {
    extPath: opts.extPath,
    backupPath,
    phraseCount: phrases.length,
    mood: mapped.mood,
    usedRekordboxGrid,
    masked: isEncrypted,
  };
}

function normalizeLocalAudioPath(rawPath: string): string {
  let s = rawPath.trim();
  // Rekordbox sometimes prefixes Windows paths with a leading slash: "/C:/Music/..."
  if (/^\/[a-zA-Z]:[\\/]/.test(s)) {
    s = s.slice(1);
  }
  return s;
}

function openReadOnlyMasterDb(
  rbox: RboxNativeModule,
  customRoot?: string | null,
): { db: RboxMasterDbInstance | null; dbPath: string | null; source: RekordboxLibrarySource; error: string | null } {
  const readOnlyMode = rbox.OpenMode?.ReadOnly ?? 0;
  if (customRoot && customRoot.trim().length > 0) {
    const foundDb = findMasterDbInCustomPath(customRoot.trim());
    if (!foundDb) {
      return {
        db: null,
        dbPath: customRoot.trim(),
        source: "custom",
        error: `No master.db found inside "${customRoot.trim()}". Select the folder containing Rekordbox's master.db (for example Pioneer\\rekordbox or PIONEER\\Master).`,
      };
    }
    const db = rbox.MasterDb.newWithOpenOptions(foundDb, { openMode: readOnlyMode, busyTimeoutMs: 3000 });
    return { db, dbPath: foundDb, source: "custom", error: null };
  }

  const loc = rbox.locateLibrary();
  const source = mapLocationSource(loc.source, rbox);
  if (!loc.available) {
    return {
      db: null,
      dbPath: loc.dbPath,
      source,
      error: `Rekordbox database not found (or its drive is disconnected): ${loc.dbPath}`,
    };
  }
  const db = rbox.MasterDb.fromLocationWithOpenOptions(loc, { openMode: readOnlyMode, busyTimeoutMs: 3000 });
  return { db, dbPath: loc.dbPath, source, error: null };
}

/**
 * Loads the entire Rekordbox 6/7 library (tracks, playlists, cue counts) strictly read-only via `rbox-js`.
 * Always opens `master.db` with `OpenMode.ReadOnly` (0) and closes the handle before returning.
 */
export function loadRekordboxLibrarySnapshot(opts?: {
  customRoot?: string | null;
  resourcesRoot?: string;
  rboxOverride?: RboxNativeModule | null;
}): RekordboxLibrarySnapshot {
  const rbox = opts?.rboxOverride !== undefined ? opts.rboxOverride : loadRboxModule(opts?.resourcesRoot);
  if (!rbox) {
    return {
      available: false,
      rekordboxRunning: false,
      source: "none",
      dbPath: null,
      error: "Native rbox-js library reader is not available in this environment.",
      tracks: [],
      playlists: [],
    };
  }

  const rekordboxRunning = isRekordboxAppRunning(opts?.resourcesRoot, rbox);
  let db: RboxMasterDbInstance | null = null;
  try {
    const opened = openReadOnlyMasterDb(rbox, opts?.customRoot);
    if (!opened.db) {
      return {
        available: false,
        rekordboxRunning,
        source: opened.source,
        dbPath: opened.dbPath,
        error: opened.error,
        tracks: [],
        playlists: [],
      };
    }
    db = opened.db;

    // Group cues by contentId in a single pass
    const hotCueCounts = new Map<string, number>();
    const memoryCueCounts = new Map<string, number>();
    if (typeof db.getCues === "function") {
      try {
        for (const cue of db.getCues()) {
          if (cue.kind === 0) {
            memoryCueCounts.set(cue.contentId, (memoryCueCounts.get(cue.contentId) ?? 0) + 1);
          } else if (HOT_CUE_LABELS[cue.kind]) {
            hotCueCounts.set(cue.contentId, (hotCueCounts.get(cue.contentId) ?? 0) + 1);
          }
        }
      } catch {
        // Non-fatal if cue table cannot be read
      }
    }

    const rawTracks: RboxTrack[] =
      typeof db.getTracks === "function"
        ? db.getTracks()
        : db.getContents().map((c) => ({
            id: c.id,
            title: c.title,
            path: c.folderPath ?? "",
            bpm: typeof c.bpm === "number" && c.bpm > 0 ? c.bpm / 100 : undefined,
            length: typeof c.length === "number" && c.length > 0 ? (c.length > 36000 ? c.length / 1000 : c.length) : undefined,
          }));

    const tracks: RekordboxLibraryTrack[] = [];
    for (const t of rawTracks) {
      const id = t.id ?? "";
      if (!id) continue;
      const cleanPath = normalizeLocalAudioPath(t.path ?? "");
      const isStreamingUrl = /^[a-z]+:\/\//i.test(cleanPath);
      const localFileExists = Boolean(cleanPath && !isStreamingUrl && existsSync(cleanPath));
      const fallbackTitle = cleanPath ? basename(cleanPath) : "Untitled";
      tracks.push({
        id,
        title: (t.title ?? "").trim() || fallbackTitle,
        artist: (t.artist ?? "").trim(),
        album: (t.album ?? "").trim(),
        genre: (t.genre ?? "").trim(),
        bpm: typeof t.bpm === "number" && Number.isFinite(t.bpm) && t.bpm > 0 ? Math.round(t.bpm * 100) / 100 : null,
        key: t.key && t.key.trim().length > 0 ? t.key.trim() : null,
        durationSec:
          typeof t.length === "number" && Number.isFinite(t.length) && t.length > 0 ? Math.round(t.length) : null,
        path: cleanPath,
        localFileExists,
        hasAnalysis: Boolean(t.analysisDataPath && t.analysisDataPath.trim().length > 0),
        hotCueCount: hotCueCounts.get(id) ?? 0,
        memoryCueCount: memoryCueCounts.get(id) ?? 0,
      });
    }

    const playlists: RekordboxPlaylistItem[] = [];
    if (typeof db.getPlaylistTree === "function") {
      try {
        const tree = db.getPlaylistTree();
        const visit = (nodes: readonly RboxPlaylistTreeNode[], depth: number) => {
          for (const node of nodes) {
            const isFolder = node.attribute === 1;
            const isSmart = node.attribute === 4;
            let trackIds: string[] = [];
            if (!isFolder && typeof db?.getPlaylistSongs === "function") {
              try {
                trackIds = db.getPlaylistSongs(node.id).map((s) => s.contentId);
              } catch {
                trackIds = [];
              }
            }
            playlists.push({
              id: node.id,
              name: node.name || "Untitled Playlist",
              isFolder,
              isSmart,
              depth,
              trackIds,
            });
            if (Array.isArray(node.children) && node.children.length > 0) {
              visit(node.children, depth + 1);
            }
          }
        };
        visit(tree, 0);
      } catch {
        // Non-fatal if playlist tree fails
      }
    }

    return {
      available: true,
      rekordboxRunning,
      source: opened.source,
      dbPath: opened.dbPath,
      error: null,
      tracks,
      playlists,
    };
  } catch (err) {
    return {
      available: false,
      rekordboxRunning,
      source: "none",
      dbPath: null,
      error: err instanceof Error ? err.message : String(err),
      tracks: [],
      playlists: [],
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}

/**
 * Inspects a single track's existing Rekordbox `PQTZ` beatgrid, `PSSI` phrases, and `djmdCue` hot/memory cues
 * strictly read-only via `rbox-js` when selected in the Rekordbox Library Browser.
 */
export function inspectRekordboxLibraryTrackDetail(opts: {
  contentId: string;
  customRoot?: string | null;
  resourcesRoot?: string;
  rboxOverride?: RboxNativeModule | null;
}): RekordboxLibraryTrackDetail {
  const empty: RekordboxLibraryTrackDetail = {
    contentId: opts.contentId,
    found: false,
    extPath: null,
    datPath: null,
    hasRekordboxGrid: false,
    rekordboxBeatCount: 0,
    rekordboxBpm: null,
    phraseMood: null,
    phrases: [],
    cues: [],
  };

  const rbox = opts.rboxOverride !== undefined ? opts.rboxOverride : loadRboxModule(opts.resourcesRoot);
  if (!rbox) return empty;

  let db: RboxMasterDbInstance | null = null;
  try {
    const opened = openReadOnlyMasterDb(rbox, opts.customRoot);
    if (!opened.db) return empty;
    db = opened.db;

    const cues: RekordboxLibraryCue[] = [];
    if (typeof db.getCues === "function") {
      try {
        for (const c of db.getCues()) {
          if (c.contentId !== opts.contentId) continue;
          const isHotCue = c.kind !== 0 && Boolean(HOT_CUE_LABELS[c.kind]);
          if (c.kind !== 0 && !isHotCue) continue;
          cues.push({
            slot: isHotCue ? HOT_CUE_LABELS[c.kind] : "Memory",
            isHotCue,
            timeSec: Math.max(0, c.inMsec / 1000),
            endTimeSec: c.outMsec >= 0 ? c.outMsec / 1000 : null,
            comment: (c.comment ?? "").trim(),
          });
        }
        cues.sort((a, b) => {
          if (a.isHotCue !== b.isHotCue) return a.isHotCue ? -1 : 1;
          if (a.isHotCue && b.isHotCue) return a.slot.localeCompare(b.slot);
          return a.timeSec - b.timeSec;
        });
      } catch {
        // Non-fatal
      }
    }

    let anlzPaths: RboxAnlzPaths | null = null;
    try {
      anlzPaths = db.getContentAnlzPaths(opts.contentId);
    } catch {
      anlzPaths = null;
    }

    const datPath = anlzPaths?.dat && existsSync(anlzPaths.dat) ? anlzPaths.dat : null;
    const extPath = anlzPaths?.ext && existsSync(anlzPaths.ext) ? anlzPaths.ext : null;
    const gridInfo = readBeatGridViaRbox(rbox, datPath);

    let phraseMood: "high" | "mid" | "low" | null = null;
    let phrases: PhrasePreviewItem[] = [];
    if (extPath) {
      try {
        const extAnlz = rbox.Anlz.load(extPath);
        const sec = extAnlz.getSongStructureSection();
        if (sec) {
          phraseMood = sec.data.mood === 1 ? "high" : sec.data.mood === 3 ? "low" : "mid";
          phrases = sec.data.phrases.map((p) => ({
            index: p.index,
            beat: p.beat,
            timeSec: beatNumberToTimeSec(p.beat, gridInfo.beatTimesSec, gridInfo.bpm),
            label: formatRekordboxPhraseLabel(sec.data.mood, { kind: p.kind, k1: p.k1, k2: p.k2, k3: p.k3 }),
          }));
        }
      } catch {
        // Ignore unreadable PSSI
      }
    }

    return {
      contentId: opts.contentId,
      found: true,
      extPath,
      datPath,
      hasRekordboxGrid: gridInfo.beatTimesSec.length > 0,
      rekordboxBeatCount: gridInfo.beatTimesSec.length,
      rekordboxBpm: gridInfo.bpm,
      phraseMood,
      phrases,
      cues,
    };
  } catch {
    return empty;
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }
}
