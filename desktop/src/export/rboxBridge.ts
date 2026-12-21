import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { copyFile, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import type { Section } from "../../../src/core/types.js";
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
