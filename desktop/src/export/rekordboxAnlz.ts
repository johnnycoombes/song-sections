import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Section } from "../../../src/core/types.js";

/**
 * Rekordbox 6/7 PSSI export XOR obfuscation base mask (19 bytes), documented in pyrekordbox:
 * ASCII "Kanzen-niRikaishita" with 0x80 added to each byte.
 */
export const PSSI_XOR_MASK = Buffer.from("CBE1EEFAE5EEADEEE9D2E9EBE1E9F3E8E9F4E1", "hex");

/** Rekordbox PSSI mood values: 1 = High (EDM/Club), 2 = Mid (Standard), 3 = Low. */
export type RekordboxMood = 1 | 2 | 3;

export type RekordboxLibrarySource = "options.json" | "rekordbox3.settings" | "default" | "custom" | "none";

export interface AnlzTagRecord {
  fourcc: string;
  lenHeader: number;
  lenTag: number;
  raw: Buffer;
}

export interface ParsedAnlzFile {
  header: Buffer;
  tags: AnlzTagRecord[];
}

export interface PqtzBeat {
  beatInBar: number;
  bpm: number;
  timeSec: number;
}

export interface PssiPhraseEntry {
  index: number; // 1-based
  beat: number; // 1-based beat index in PQTZ
  kind: number;
  k1?: number;
  k2?: number;
  k3?: number;
}

export interface ParsedPssi {
  version: number;
  mood: number;
  endBeat: number;
  bank: number;
  masked: boolean;
  entries: PssiPhraseEntry[];
}

export interface TrackAnlzMatch {
  extPath: string;
  datPath: string | null;
  storedPath: string;
  matchType: "full-path" | "filename";
  duplicateCandidates: number;
}

export interface DiscoveredAnlzRoots {
  source: RekordboxLibrarySource;
  masterDbPath: string | null;
  /** All candidate USBANLZ directories checked (in priority order). */
  candidateDirs: string[];
  /** Existing candidate directories on disk (in priority order). */
  existingDirs: string[];
}

export interface TrackAnlzScanResult {
  match: TrackAnlzMatch | null;
  scannedTracks: number;
  duplicateCandidates: number;
  searchedDirs: string[];
  existingDirs: string[];
}

export interface PhrasePreviewItem {
  index: number;
  beat: number;
  timeSec: number;
  label: string;
  sourceLabel?: string;
}

export type RekordboxBackendEngine = "rbox-masterdb" | "anlz-scan";

export interface RekordboxAnlzInspection {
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
  existingPhrases: PhrasePreviewItem[];
  plannedPhrases: PhrasePreviewItem[];
  plannedMood: "high" | "mid";
  isMasked: boolean;
}

export interface WritePssiResult {
  extPath: string;
  backupPath: string;
  phraseCount: number;
  mood: RekordboxMood;
  usedRekordboxGrid: boolean;
  masked: boolean;
}

/** Parses a Rekordbox ANLZ binary file (.DAT / .EXT / .2EX) preserving every tag's raw bytes. */
export function parseAnlzFile(buf: Buffer): ParsedAnlzFile {
  if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "PMAI") {
    throw new Error("Not a valid Rekordbox ANLZ file (missing PMAI header).");
  }
  const lenHeader = buf.readUInt32BE(4);
  const lenFile = buf.readUInt32BE(8);
  if (lenHeader < 12 || lenHeader > buf.length) {
    throw new Error(`Invalid ANLZ header length (${lenHeader}).`);
  }
  const end = Math.min(buf.length, lenFile);
  const header = Buffer.from(buf.subarray(0, lenHeader));
  const tags: AnlzTagRecord[] = [];
  let offset = lenHeader;
  while (offset + 12 <= end) {
    const fourcc = buf.toString("ascii", offset, offset + 4);
    const tagLenHeader = buf.readUInt32BE(offset + 4);
    const tagLen = buf.readUInt32BE(offset + 8);
    if (tagLen < 12 || offset + tagLen > end) {
      throw new Error(`Corrupt ANLZ tag "${fourcc}" at offset ${offset} (len=${tagLen}).`);
    }
    tags.push({
      fourcc,
      lenHeader: tagLenHeader,
      lenTag: tagLen,
      raw: Buffer.from(buf.subarray(offset, offset + tagLen)),
    });
    offset += tagLen;
  }
  return { header, tags };
}

/** Rebuilds a Rekordbox ANLZ binary file with updated `len_file` in the PMAI header. */
export function buildAnlzFile(parsed: ParsedAnlzFile): Buffer {
  const header = Buffer.from(parsed.header);
  const bodyLen = parsed.tags.reduce((sum, t) => sum + t.raw.length, 0);
  const totalLen = header.length + bodyLen;
  header.writeUInt32BE(totalLen, 8);
  return Buffer.concat([header, ...parsed.tags.map((t) => t.raw)], totalLen);
}

/** Decodes the UTF-16BE track path stored inside a PPTH tag. */
export function decodePpthTag(tagRaw: Buffer): string | null {
  if (tagRaw.length < 16 || tagRaw.toString("ascii", 0, 4) !== "PPTH") return null;
  const lenHeader = tagRaw.readUInt32BE(4);
  const lenPath = tagRaw.readUInt32BE(12);
  if (lenPath < 2 || lenHeader + lenPath > tagRaw.length) return null;
  const bytes = Buffer.from(tagRaw.subarray(lenHeader, lenHeader + lenPath));
  if (bytes.length % 2 !== 0) return null;
  bytes.swap16();
  const decoded = bytes.toString("utf16le").replace(/\0+$/, "");
  return decoded.length > 0 ? decoded : null;
}

/** Extracts the track path from a parsed ANLZ file's PPTH tag. */
export function readPpthPath(parsed: ParsedAnlzFile): string | null {
  const tag = parsed.tags.find((t) => t.fourcc === "PPTH");
  return tag ? decodePpthTag(tag.raw) : null;
}

/**
 * Reads the PPTH tag from an ANLZ file strictly read-only.
 * Uses a fast 4 KB leading read when PPTH appears near the start, falling back to full parse if needed.
 */
export async function readPpthFast(filePath: string): Promise<string | null> {
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead < 28 || buf.toString("ascii", 0, 4) !== "PMAI") return null;
    const lenHeader = buf.readUInt32BE(4);
    const lenFile = buf.readUInt32BE(8);
    let offset = lenHeader;
    while (offset + 12 <= bytesRead && offset < lenFile) {
      const fourcc = buf.toString("ascii", offset, offset + 4);
      const tagLen = buf.readUInt32BE(offset + 8);
      if (tagLen < 12) break;
      if (fourcc === "PPTH") {
        if (offset + tagLen <= bytesRead) {
          return decodePpthTag(buf.subarray(offset, offset + tagLen));
        }
        break; // Long path (>4 KB): fall back to full read below
      }
      offset += tagLen;
    }
    if (offset >= lenFile) return null;
    const full = await fh.readFile();
    return readPpthPath(parseAnlzFile(full));
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

/** Extracts Rekordbox's beat grid from a PQTZ tag (typically in ANLZ0000.DAT). */
export function readPqtzBeats(parsed: ParsedAnlzFile): PqtzBeat[] {
  const tag = parsed.tags.find((t) => t.fourcc === "PQTZ");
  if (!tag || tag.raw.length < 24) return [];
  const lenHeader = tag.raw.readUInt32BE(4);
  const count = tag.raw.readUInt32BE(20);
  const beats: PqtzBeat[] = [];
  for (let i = 0; i < count; i++) {
    const off = lenHeader + i * 8;
    if (off + 8 > tag.raw.length) break;
    beats.push({
      beatInBar: tag.raw.readUInt16BE(off),
      bpm: tag.raw.readUInt16BE(off + 2) / 100,
      timeSec: tag.raw.readUInt32BE(off + 4) / 1000,
    });
  }
  return beats;
}

function xorPssiPayload(buf: Buffer, version: number, lenEntries: number): void {
  const maskStart = version % PSSI_XOR_MASK.length;
  for (let x = 0; x < buf.length - 18; x++) {
    const mask = (PSSI_XOR_MASK[(x + maskStart) % PSSI_XOR_MASK.length] + lenEntries) & 0xff;
    buf[18 + x] ^= mask;
  }
}

function decodePssiCandidate(buf: Buffer, lenEntryBytes: number, lenEntries: number): {
  mood: number;
  endBeat: number;
  bank: number;
  entries: PssiPhraseEntry[];
  valid: boolean;
} {
  const mood = buf.readUInt16BE(18);
  const endBeat = buf.readUInt16BE(26);
  const bank = buf.readUInt8(30);
  const entries: PssiPhraseEntry[] = [];
  for (let i = 0; i < lenEntries; i++) {
    const off = 32 + i * lenEntryBytes;
    if (off + 24 > buf.length) break;
    entries.push({
      index: buf.readUInt16BE(off),
      beat: buf.readUInt16BE(off + 2),
      kind: buf.readUInt16BE(off + 4),
      k1: buf.readUInt8(off + 7),
      k2: buf.readUInt8(off + 9),
      k3: buf.readUInt8(off + 19),
    });
  }
  const valid =
    mood >= 1 &&
    mood <= 3 &&
    entries.length === lenEntries &&
    entries.every((e, i) => e.index === i + 1 && e.beat > 0 && e.beat <= endBeat && (i === 0 || entries[i - 1].beat < e.beat));
  return { mood, endBeat, bank, entries, valid };
}

/** Parses a PSSI (Song Structure) tag, automatically handling both plaintext and XOR-masked forms. */
export function parsePssiTag(tagRaw: Buffer): ParsedPssi {
  if (tagRaw.length < 32 || tagRaw.toString("ascii", 0, 4) !== "PSSI") {
    throw new Error("Invalid PSSI tag.");
  }
  const version = tagRaw.readUInt16BE(12);
  const lenEntryBytes = tagRaw.readUInt16BE(14);
  const lenEntries = tagRaw.readUInt16BE(16);

  // Check plaintext first, then XOR-unmasked; validate full phrase structure (at some counts like 53,
  // XOR-masked mood bytes can accidentally fall in 1..3).
  const plainBuf = Buffer.from(tagRaw);
  const plain = decodePssiCandidate(plainBuf, lenEntryBytes, lenEntries);
  if (plain.valid) {
    return { version, mood: plain.mood, endBeat: plain.endBeat, bank: plain.bank, masked: false, entries: plain.entries };
  }

  const unmaskedBuf = Buffer.from(tagRaw);
  xorPssiPayload(unmaskedBuf, version, lenEntries);
  const unmasked = decodePssiCandidate(unmaskedBuf, lenEntryBytes, lenEntries);
  if (unmasked.valid || unmasked.mood >= 1 && unmasked.mood <= 3) {
    return {
      version,
      mood: unmasked.mood,
      endBeat: unmasked.endBeat,
      bank: unmasked.bank,
      masked: true,
      entries: unmasked.entries,
    };
  }

  return { version, mood: plain.mood, endBeat: plain.endBeat, bank: plain.bank, masked: false, entries: plain.entries };
}

/** Formats a Rekordbox PSSI mood + kind ID into Rekordbox's human-readable phrase label. */
export function formatRekordboxPhraseLabel(mood: number, entry: Pick<PssiPhraseEntry, "kind" | "k1" | "k2" | "k3">): string {
  if (mood === 1) {
    // High / Club mood
    switch (entry.kind) {
      case 1:
        return entry.k1 === 1 ? "Intro 1" : "Intro 2";
      case 2:
        if (entry.k2 === 0 && entry.k3 === 0) return "Up 1";
        if (entry.k2 === 0 && entry.k3 === 1) return "Up 2";
        return "Up 3";
      case 3:
        return "Down";
      case 5:
        return entry.k1 === 1 ? "Chorus 1" : "Chorus 2";
      case 6:
        return entry.k1 === 1 ? "Outro 1" : "Outro 2";
      default:
        return `Phrase ${entry.kind}`;
    }
  }
  if (mood === 3) {
    // Low mood
    switch (entry.kind) {
      case 1:
        return "Intro";
      case 2:
      case 3:
      case 4:
        return "Verse 1";
      case 5:
      case 6:
      case 7:
        return "Verse 2";
      case 8:
        return "Bridge";
      case 9:
        return "Chorus";
      case 10:
        return "Outro";
      default:
        return `Phrase ${entry.kind}`;
    }
  }
  // Mid mood (default)
  switch (entry.kind) {
    case 1:
      return "Intro";
    case 2:
      return "Verse 1";
    case 3:
      return "Verse 2";
    case 4:
      return "Verse 3";
    case 5:
      return "Verse 4";
    case 6:
      return "Verse 5";
    case 7:
      return "Verse 6";
    case 8:
      return "Bridge";
    case 9:
      return "Chorus";
    case 10:
      return "Outro";
    default:
      return `Phrase ${entry.kind}`;
  }
}

/** Builds a valid binary PSSI (Song Structure) tag (plaintext by default for local Rekordbox 6/7 library). */
export function buildPssiTag(opts: {
  mood: RekordboxMood;
  endBeat: number;
  entries: readonly PssiPhraseEntry[];
  bank?: number;
  version?: number;
  masked?: boolean;
}): Buffer {
  const version = opts.version ?? 0;
  const lenEntryBytes = 24;
  const lenHeader = 32;
  const lenEntries = opts.entries.length;
  const lenTag = lenHeader + lenEntries * lenEntryBytes;
  const buf = Buffer.alloc(lenTag);

  buf.write("PSSI", 0, "ascii");
  buf.writeUInt32BE(lenHeader, 4);
  buf.writeUInt32BE(lenTag, 8);
  buf.writeUInt16BE(version, 12);
  buf.writeUInt16BE(lenEntryBytes, 14);
  buf.writeUInt16BE(lenEntries, 16);
  buf.writeUInt16BE(opts.mood, 18);
  // bytes 20..25 = u1 (zeroes)
  buf.writeUInt16BE(Math.max(1, Math.min(0xffff, Math.round(opts.endBeat))), 26);
  // bytes 28..29 = u2 (zeroes)
  buf.writeUInt8(opts.bank ?? 0, 30);
  // byte 31 = u3 (0)

  opts.entries.forEach((e, i) => {
    const off = lenHeader + i * lenEntryBytes;
    buf.writeUInt16BE(e.index, off);
    buf.writeUInt16BE(Math.max(1, Math.min(0xffff, Math.round(e.beat))), off + 2);
    buf.writeUInt16BE(e.kind, off + 4);
    buf.writeUInt8(e.k1 ?? 0, off + 7);
    buf.writeUInt8(e.k2 ?? 0, off + 9);
    buf.writeUInt8(e.k3 ?? 0, off + 19);
  });

  if (opts.masked) {
    xorPssiPayload(buf, version, lenEntries);
  }
  return buf;
}

/** Normalizes paths across Windows/POSIX for matching PPTH stored paths against local audio file paths. */
export function normalizeTrackPath(p: string): string {
  let s = p.replace(/\\/g, "/").trim().normalize("NFC");
  // Rekordbox sometimes stores Windows paths with a leading slash: "/C:/Users/..."
  if (/^\/[a-zA-Z]:\//.test(s)) s = s.slice(1);
  // Collapse duplicate slashes
  s = s.replace(/\/+/g, "/");
  return s.toLowerCase();
}

/**
 * Extracts and normalizes the audio filename from a local path or Rekordbox PPTH value.
 * Handles Rekordbox 7's local `?/filename.mp3` format as well as full Windows/POSIX/USB paths.
 */
export function extractNormalizedFilename(p: string): string | null {
  const cleaned = p.replace(/\\/g, "/").trim();
  if (!cleaned) return null;
  const lastSlash = cleaned.lastIndexOf("/");
  let name = lastSlash >= 0 ? cleaned.slice(lastSlash + 1) : cleaned;
  // Defensively strip leading "?" if stored without a slash
  if (name.startsWith("?") && name.length > 1) name = name.slice(1);
  name = name.trim().normalize("NFC").toLowerCase();
  return name.length > 0 ? name : null;
}

function nearestBeatNumber(timeSec: number, beatTimesSec: readonly number[]): number {
  if (beatTimesSec.length === 0) return 1;
  let lo = 0;
  let hi = beatTimesSec.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (beatTimesSec[mid] < timeSec) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(beatTimesSec[lo - 1] - timeSec) <= Math.abs(beatTimesSec[lo] - timeSec)) {
    return lo; // 1-based index of (lo - 1)
  }
  return lo + 1; // 1-based index of lo
}

function beatNumberToTimeSec(beat: number, beatTimesSec: readonly number[], fallbackBpm?: number | null): number {
  if (beatTimesSec.length > 0) {
    const idx = Math.max(0, Math.min(beatTimesSec.length - 1, beat - 1));
    return beatTimesSec[idx];
  }
  const bpm = fallbackBpm && fallbackBpm > 0 ? fallbackBpm : 120;
  return Math.max(0, (beat - 1) * (60 / bpm));
}

function classifyMidPhrase(label: string, verseLetterMap: Map<string, number>): number {
  const lower = label.toLowerCase();
  if (/\b(intro|start)\b/.test(lower)) return 1; // Intro
  if (/\b(outro|end)\b/.test(lower)) return 10; // Outro
  if (/\bchorus\b/.test(lower)) return 9; // Chorus
  if (/\b(bridge|break|inst|instrumental|solo)\b/.test(lower)) return 8; // Bridge

  // Group verses/other sections by their Song Sections letter (A, B, C...) into Verse 1..6 (IDs 2..7)
  const letterMatch = /^([A-Z]+)/.exec(label.trim());
  const key = letterMatch ? letterMatch[1] : lower;
  let verseId = verseLetterMap.get(key);
  if (verseId === undefined) {
    verseId = 2 + (verseLetterMap.size % 6); // 2..7 = Verse 1..6
    verseLetterMap.set(key, verseId);
  }
  return verseId;
}

function classifyHighPhrase(label: string): { kind: number; k1?: number; k2?: number; k3?: number } {
  const lower = label.toLowerCase();
  if (/\b(intro|start)\b/.test(lower)) return { kind: 1, k1: 1 }; // Intro 1
  if (/\b(outro|end)\b/.test(lower)) return { kind: 6, k1: 1 }; // Outro 1
  if (/\bchorus\b/.test(lower)) return { kind: 5, k1: 1 }; // Chorus 1
  if (/\b(bridge|break)\b/.test(lower)) return { kind: 3 }; // Down
  return { kind: 2, k2: 0, k3: 0 }; // Up 1
}

/**
 * Converts Song Sections boundaries + labels into Rekordbox PSSI phrase entries aligned to `beatTimesSec`.
 */
export function mapSectionsToRekordboxPhrases(opts: {
  sections: readonly Section[];
  beatTimesSec: readonly number[];
  durationSec: number;
  bpm?: number | null;
  mood?: RekordboxMood;
}): { mood: RekordboxMood; endBeat: number; entries: PssiPhraseEntry[]; sourceLabels: string[] } {
  const mood: RekordboxMood = opts.mood ?? 2;
  let beats = opts.beatTimesSec;
  if (beats.length === 0) {
    const bpm = opts.bpm && opts.bpm > 0 ? opts.bpm : 120;
    const step = 60 / bpm;
    const count = Math.max(1, Math.ceil(opts.durationSec / step));
    beats = Array.from({ length: count }, (_, i) => i * step);
  }

  const maxBeat = Math.max(1, beats.length);
  const verseLetters = new Map<string, number>();
  const entries: PssiPhraseEntry[] = [];
  const sourceLabels: string[] = [];

  for (const sec of opts.sections) {
    let beat = nearestBeatNumber(sec.start, beats);
    if (entries.length === 0) {
      beat = Math.max(1, beat);
    } else {
      const prev = entries[entries.length - 1].beat;
      if (beat <= prev) beat = prev + 1;
    }
    if (beat > maxBeat) break;

    if (mood === 1) {
      const h = classifyHighPhrase(sec.label);
      entries.push({ index: entries.length + 1, beat, ...h });
    } else {
      const kind = classifyMidPhrase(sec.label, verseLetters);
      entries.push({ index: entries.length + 1, beat, kind });
    }
    sourceLabels.push(sec.label);
  }

  if (entries.length === 0) {
    entries.push({ index: 1, beat: 1, kind: 1 });
    sourceLabels.push("Intro");
  }

  const lastSecEnd = opts.sections[opts.sections.length - 1]?.end ?? opts.durationSec;
  const endBeat = Math.max(entries[entries.length - 1].beat + 1, Math.min(maxBeat + 1, nearestBeatNumber(lastSecEnd, beats)));

  return { mood, endBeat, entries, sourceLabels };
}

/** Parses Rekordbox 6/7 `rekordboxAgent/storage/options.json` (read-only). */
export function parseRekordboxOptionsJson(raw: string): {
  dbPath: string | null;
  analysisDataRootPath: string | null;
} {
  try {
    const data = JSON.parse(raw) as { options?: unknown };
    let dbPath: string | null = null;
    let analysisDataRootPath: string | null = null;
    const opts = data?.options;
    if (Array.isArray(opts)) {
      for (const item of opts) {
        if (Array.isArray(item) && item.length >= 2 && typeof item[0] === "string" && typeof item[1] === "string") {
          const k = item[0].trim();
          const v = item[1].trim();
          if (!v) continue;
          if (k === "db-path") dbPath = v;
          else if (k === "analysis-data-root-path") analysisDataRootPath = v;
        }
      }
    } else if (opts && typeof opts === "object") {
      const rec = opts as Record<string, unknown>;
      if (typeof rec["db-path"] === "string" && rec["db-path"].trim()) dbPath = rec["db-path"].trim();
      if (typeof rec["analysis-data-root-path"] === "string" && rec["analysis-data-root-path"].trim()) {
        analysisDataRootPath = rec["analysis-data-root-path"].trim();
      }
    }
    return { dbPath, analysisDataRootPath };
  } catch {
    return { dbPath: null, analysisDataRootPath: null };
  }
}

/** Parses Rekordbox 6/7 `rekordbox3.settings` XML for `masterDbDirectory` (read-only). */
export function parseRekordboxSettingsXml(raw: string): {
  masterDbDirectory: string | null;
} {
  const valueTags = raw.match(/<VALUE\b[^>]*>/gi) ?? [];
  for (const tag of valueTags) {
    const nameMatch = /\bname\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (!nameMatch || nameMatch[1] !== "masterDbDirectory") continue;
    const valMatch = /\bval\s*=\s*["']([^"']+)["']/i.exec(tag);
    if (valMatch && valMatch[1].trim()) {
      return { masterDbDirectory: valMatch[1].trim() };
    }
  }
  return { masterDbDirectory: null };
}

function getPioneerAppDir(override?: string | null): string | null {
  if (override && override.trim()) return resolve(override.trim());
  if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    return join(appData, "Pioneer");
  }
  if (process.platform === "darwin") {
    return join(homedir(), "Library", "Application Support", "Pioneer");
  }
  return null;
}

/**
 * Expands any user-chosen or config-derived Rekordbox directory (e.g. `D:\`, `D:\PIONEER\Master`,
 * `%APPDATA%\Pioneer\rekordbox`, `...\share`, `...\PIONEER`, or `...\USBANLZ`) into candidate
 * `USBANLZ` directories in priority order.
 */
export function expandAnlzRootCandidates(inputPath: string): string[] {
  const base = resolve(inputPath);
  const candidates: string[] = [];
  const add = (p: string) => {
    const norm = resolve(p);
    if (!candidates.some((c) => c.toLowerCase() === norm.toLowerCase())) {
      candidates.push(norm);
    }
  };

  const leaf = basename(base).toLowerCase();
  if (leaf === "usbanlz") {
    add(base);
    return candidates;
  }

  // Prefer the most specific USBANLZ descendants first so we don't accidentally walk huge unrelated parent trees
  add(join(base, "USBANLZ"));
  add(join(base, "PIONEER", "USBANLZ"));
  add(join(base, "share", "PIONEER", "USBANLZ"));
  add(join(base, "Master", "share", "PIONEER", "USBANLZ"));
  add(join(base, "PIONEER", "Master", "share", "PIONEER", "USBANLZ"));
  add(join(base, "rekordbox", "share", "PIONEER", "USBANLZ"));
  add(join(base, "rekordbox7", "share", "PIONEER", "USBANLZ"));
  add(join(base, "rekordbox6", "share", "PIONEER", "USBANLZ"));
  // Fall back to the exact folder itself (e.g., if user picked a single track's ANLZ folder or custom root)
  add(base);
  return candidates;
}

/** Standard local Rekordbox 6/7 USBANLZ fallback folders for the current OS. */
export function defaultRekordboxAnlzRoots(): string[] {
  const roots: string[] = [];
  if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    roots.push(join(appData, "Pioneer", "rekordbox", "share", "PIONEER", "USBANLZ"));
    roots.push(join(appData, "Pioneer", "rekordbox7", "share", "PIONEER", "USBANLZ"));
    roots.push(join(appData, "Pioneer", "rekordbox6", "share", "PIONEER", "USBANLZ"));
  } else if (process.platform === "darwin") {
    roots.push(join(homedir(), "Library", "Pioneer", "rekordbox", "share", "PIONEER", "USBANLZ"));
    roots.push(join(homedir(), "Library", "Application Support", "Pioneer", "rekordbox", "share", "PIONEER", "USBANLZ"));
  }
  return roots;
}

/**
 * Discovers Rekordbox 6/7 `USBANLZ` directories strictly read-only by checking:
 *  1. User-specified custom folder (if given)
 *  2. `%APPDATA%\Pioneer\rekordboxAgent\storage\options.json` (`analysis-data-root-path`, `db-path`)
 *  3. `%APPDATA%\Pioneer\rekordbox6\rekordbox3.settings` (`masterDbDirectory`)
 *  4. Standard OS default `Pioneer/rekordbox/share/PIONEER/USBANLZ` locations
 */
export async function discoverRekordboxAnlzRoots(opts?: {
  customRoot?: string | null;
  pioneerAppDir?: string | null;
}): Promise<DiscoveredAnlzRoots> {
  const candidateDirs: string[] = [];
  const addCandidate = (p: string) => {
    const norm = resolve(p);
    if (!candidateDirs.some((c) => c.toLowerCase() === norm.toLowerCase())) {
      candidateDirs.push(norm);
    }
  };

  if (opts?.customRoot && opts.customRoot.trim().length > 0) {
    const custom = resolve(opts.customRoot.trim());
    const expanded = expandAnlzRootCandidates(custom);
    // Keep any existing specific USBANLZ match first; otherwise include the custom folder itself
    const specificExisting = expanded.filter((p) => p.toLowerCase() !== custom.toLowerCase() && existsSync(p));
    if (specificExisting.length > 0) {
      for (const p of specificExisting) addCandidate(p);
    } else {
      addCandidate(custom);
      for (const p of expanded) addCandidate(p);
    }
    const masterCandidate = existsSync(join(custom, "master.db")) ? join(custom, "master.db") : null;
    const existingDirs = candidateDirs.filter((d) => existsSync(d));
    return {
      source: "custom",
      masterDbPath: masterCandidate,
      candidateDirs,
      existingDirs,
    };
  }

  let source: RekordboxLibrarySource = "none";
  let masterDbPath: string | null = null;
  const pioneerAppDir = getPioneerAppDir(opts?.pioneerAppDir);

  if (pioneerAppDir) {
    // 1. Check rekordbox3.settings first (masterDbDirectory takes precedence over options.json after a library move)
    for (const folder of ["rekordbox7", "rekordbox6"]) {
      const settingsPath = join(pioneerAppDir, folder, "rekordbox3.settings");
      if (!existsSync(settingsPath)) continue;
      try {
        const raw = await readFile(settingsPath, "utf8");
        const parsed = parseRekordboxSettingsXml(raw);
        if (parsed.masterDbDirectory) {
          if (!masterDbPath) {
            const dbCandidate = join(parsed.masterDbDirectory, "master.db");
            if (existsSync(dbCandidate)) masterDbPath = dbCandidate;
          }
          const settingsCandidates = [
            join(parsed.masterDbDirectory, "share", "PIONEER", "USBANLZ"),
            join(parsed.masterDbDirectory, "PIONEER", "USBANLZ"),
          ];
          for (const c of settingsCandidates) addCandidate(c);
          if (source === "none" && settingsCandidates.some((c) => existsSync(c))) {
            source = "rekordbox3.settings";
          }
        }
      } catch {
        // Ignore unreadable settings file
      }
    }

    // 2. Check rekordboxAgent/storage/options.json (Rekordbox 6 & 7 agent config)
    const optionsPath = join(pioneerAppDir, "rekordboxAgent", "storage", "options.json");
    if (existsSync(optionsPath)) {
      try {
        const raw = await readFile(optionsPath, "utf8");
        const parsed = parseRekordboxOptionsJson(raw);
        if (!masterDbPath && parsed.dbPath) {
          masterDbPath = parsed.dbPath;
        }
        const optCandidates: string[] = [];
        if (parsed.analysisDataRootPath) {
          optCandidates.push(join(parsed.analysisDataRootPath, "PIONEER", "USBANLZ"));
          optCandidates.push(join(parsed.analysisDataRootPath, "USBANLZ"));
        }
        if (parsed.dbPath) {
          const dbDir = dirname(parsed.dbPath);
          optCandidates.push(join(dbDir, "share", "PIONEER", "USBANLZ"));
          optCandidates.push(join(dbDir, "PIONEER", "USBANLZ"));
        }
        for (const c of optCandidates) addCandidate(c);
        if (source === "none" && optCandidates.some((c) => existsSync(c))) {
          source = "options.json";
        }
      } catch {
        // Ignore unreadable options.json and fall back
      }
    }

    // Also include Pioneer app dir's own rekordbox/share/PIONEER/USBANLZ (covers tests & Windows Roaming)
    addCandidate(join(pioneerAppDir, "rekordbox", "share", "PIONEER", "USBANLZ"));
  }

  // 3. Standard OS defaults (only when not overriding pioneerAppDir for isolated tests)
  if (!opts?.pioneerAppDir) {
    for (const r of defaultRekordboxAnlzRoots()) {
      addCandidate(r);
    }
  }

  const existingDirs = candidateDirs.filter((d) => existsSync(d));
  if (source === "none" && existingDirs.length > 0) {
    source = "default";
  }

  return {
    source,
    masterDbPath,
    candidateDirs,
    existingDirs,
  };
}

async function readCandidatePqtzStats(datPath: string | null): Promise<{ beatCount: number; lastBeatSec: number; medianBpm: number | null } | null> {
  if (!datPath || !existsSync(datPath)) return null;
  try {
    const parsed = parseAnlzFile(await readFile(datPath));
    const beats = readPqtzBeats(parsed);
    if (beats.length === 0) return null;
    const lastBeatSec = beats[beats.length - 1].timeSec;
    const bpms = beats
      .map((b) => b.bpm)
      .filter((b) => b > 0)
      .sort((a, b) => a - b);
    const medianBpm = bpms.length > 0 ? bpms[bpms.length >> 1] : null;
    return { beatCount: beats.length, lastBeatSec, medianBpm };
  } catch {
    return null;
  }
}

async function pickBestFilenameCandidate(
  candidates: readonly TrackAnlzMatch[],
  hint?: { durationSec?: number; bpm?: number | null },
): Promise<TrackAnlzMatch> {
  if (candidates.length === 1 || (!hint?.durationSec && !hint?.bpm)) {
    return candidates[0];
  }
  let best = candidates[0];
  let bestScore = Number.POSITIVE_INFINITY;

  for (const cand of candidates) {
    const stats = await readCandidatePqtzStats(cand.datPath);
    if (!stats) continue;
    let score = 0;
    if (hint.durationSec && hint.durationSec > 0) {
      // Last beat typically lands shortly before audio duration end; penalize large discrepancies
      score += Math.abs(hint.durationSec - stats.lastBeatSec);
    }
    if (hint.bpm && hint.bpm > 0 && stats.medianBpm && stats.medianBpm > 0) {
      const diffDirect = Math.abs(hint.bpm - stats.medianBpm);
      const diffHalf = Math.abs(hint.bpm - stats.medianBpm * 2);
      const diffDouble = Math.abs(hint.bpm * 2 - stats.medianBpm);
      score += Math.min(diffDirect, diffHalf + 1, diffDouble + 1) * 2;
    }
    if (score < bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  return best;
}

/**
 * Scans Rekordbox's `USBANLZ` directory tree strictly read-only for the `ANLZ*.EXT` file matching `audioFilePath`.
 * Supports both full-path `PPTH` (Rekordbox 6 / USB exports) and Rekordbox 7's `?/filename` local `PPTH` format,
 * disambiguating duplicate filenames with companion `ANLZ*.DAT` `PQTZ` beatgrid stats when needed.
 */
export async function scanTrackAnlzFiles(
  audioFilePath: string,
  searchRoots: readonly string[],
  hint?: { durationSec?: number; bpm?: number | null },
): Promise<TrackAnlzScanResult> {
  const targetNorm = normalizeTrackPath(resolve(audioFilePath));
  const targetFilename = extractNormalizedFilename(audioFilePath);

  // Resolve any parent folder passed in (e.g. D:\PIONEER\Master) to its USBANLZ directory if present
  const resolvedRoots: string[] = [];
  for (const rawRoot of searchRoots) {
    const abs = resolve(rawRoot);
    const expanded = expandAnlzRootCandidates(abs);
    const specificExisting = expanded.filter((p) => p.toLowerCase() !== abs.toLowerCase() && existsSync(p));
    const list = specificExisting.length > 0 ? specificExisting : [abs];
    for (const p of list) {
      if (!resolvedRoots.some((r) => r.toLowerCase() === p.toLowerCase())) {
        resolvedRoots.push(p);
      }
    }
  }

  const existingDirs = resolvedRoots.filter((d) => existsSync(d));
  const extFiles: string[] = [];

  const collectExtFiles = async (dir: string, depth: number): Promise<void> => {
    if (depth > 6 || !existsSync(dir)) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(full);
      } else if (/^ANLZ\d+\.EXT$/i.test(entry.name)) {
        extFiles.push(full);
      }
    }
    for (const sub of subdirs) {
      await collectExtFiles(sub, depth + 1);
    }
  };

  for (const dir of existingDirs) {
    await collectExtFiles(dir, 0);
  }

  let scannedTracks = 0;
  let fullPathHit: TrackAnlzMatch | null = null;
  const filenameHits: TrackAnlzMatch[] = [];
  const BATCH_SIZE = 16;

  for (let i = 0; i < extFiles.length && !fullPathHit; i += BATCH_SIZE) {
    const batch = extFiles.slice(i, i + BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (extPath) => {
        const datCandidate = join(dirname(extPath), basename(extPath).replace(/\.EXT$/i, ".DAT"));
        const datPath = existsSync(datCandidate) ? datCandidate : null;
        let stored = await readPpthFast(extPath);
        if (!stored && datPath) {
          stored = await readPpthFast(datPath);
        }
        return { extPath, datPath, stored };
      }),
    );

    for (const item of results) {
      scannedTracks++;
      if (!item.stored) continue;
      if (normalizeTrackPath(item.stored) === targetNorm) {
        fullPathHit = {
          extPath: item.extPath,
          datPath: item.datPath,
          storedPath: item.stored,
          matchType: "full-path",
          duplicateCandidates: 1,
        };
        break;
      }
      if (targetFilename) {
        const storedFilename = extractNormalizedFilename(item.stored);
        if (storedFilename === targetFilename) {
          filenameHits.push({
            extPath: item.extPath,
            datPath: item.datPath,
            storedPath: item.stored,
            matchType: "filename",
            duplicateCandidates: 1,
          });
        }
      }
    }
  }

  if (fullPathHit) {
    return {
      match: fullPathHit,
      scannedTracks,
      duplicateCandidates: 1,
      searchedDirs: resolvedRoots,
      existingDirs,
    };
  }

  if (filenameHits.length > 0) {
    const best = await pickBestFilenameCandidate(filenameHits, hint);
    return {
      match: { ...best, duplicateCandidates: filenameHits.length },
      scannedTracks,
      duplicateCandidates: filenameHits.length,
      searchedDirs: resolvedRoots,
      existingDirs,
    };
  }

  return {
    match: null,
    scannedTracks,
    duplicateCandidates: 0,
    searchedDirs: resolvedRoots,
    existingDirs,
  };
}

/** Convenience wrapper returning only the matched ANLZ files (or null). */
export async function findTrackAnlzFiles(
  audioFilePath: string,
  searchRoots: readonly string[],
  hint?: { durationSec?: number; bpm?: number | null },
): Promise<TrackAnlzMatch | null> {
  const res = await scanTrackAnlzFiles(audioFilePath, searchRoots, hint);
  return res.match;
}

/**
 * Strictly read-only inspection of Rekordbox 7's local library for a track:
 * discovers the DB/USBANLZ folder, matches the track's ANLZ files, reads its existing PQTZ beatgrid
 * and PSSI phrases, and previews the planned Song Sections phrases without modifying any file on disk.
 */
export async function inspectRekordboxTrack(opts: {
  audioFilePath: string;
  sections: readonly Section[];
  fallbackBeats?: readonly number[];
  fallbackBpm?: number | null;
  durationSec: number;
  mood?: RekordboxMood;
  customRoot?: string | null;
  pioneerAppDir?: string | null;
  rekordboxRunning?: boolean;
}): Promise<RekordboxAnlzInspection> {
  const plannedMoodNum: RekordboxMood = opts.mood === 1 ? 1 : 2;
  const plannedMood: "high" | "mid" = plannedMoodNum === 1 ? "high" : "mid";

  const discovered = await discoverRekordboxAnlzRoots({
    customRoot: opts.customRoot,
    pioneerAppDir: opts.pioneerAppDir,
  });

  const scan = await scanTrackAnlzFiles(opts.audioFilePath, discovered.existingDirs.length > 0 ? discovered.existingDirs : discovered.candidateDirs, {
    durationSec: opts.durationSec,
    bpm: opts.fallbackBpm,
  });

  const searchedDir = discovered.existingDirs[0] ?? discovered.candidateDirs[0] ?? "";
  const baseResult: RekordboxAnlzInspection = {
    engine: "anlz-scan",
    rekordboxRunning: opts.rekordboxRunning ?? false,
    found: false,
    libraryFound: discovered.existingDirs.length > 0,
    librarySource: discovered.source,
    masterDbPath: discovered.masterDbPath,
    searchedDir,
    searchedDirs: discovered.candidateDirs,
    scannedTracks: scan.scannedTracks,
    trackTitle: null,
    extPath: null,
    datPath: null,
    storedPath: null,
    matchType: null,
    duplicateCandidates: scan.duplicateCandidates,
    hasRekordboxGrid: false,
    rekordboxBeatCount: 0,
    rekordboxBpm: null,
    existingMood: null,
    existingPhrases: [],
    plannedPhrases: [],
    plannedMood,
    isMasked: false,
  };

  if (!scan.match) {
    return baseResult;
  }

  let beatTimesSec: number[] = [];
  let hasRekordboxGrid = false;
  let rekordboxBpm: number | null = null;
  if (scan.match.datPath && existsSync(scan.match.datPath)) {
    try {
      const datParsed = parseAnlzFile(await readFile(scan.match.datPath));
      const pqtz = readPqtzBeats(datParsed);
      if (pqtz.length > 0) {
        beatTimesSec = pqtz.map((b) => b.timeSec);
        hasRekordboxGrid = true;
        const bpms = pqtz
          .map((b) => b.bpm)
          .filter((b) => b > 0)
          .sort((a, b) => a - b);
        rekordboxBpm = bpms.length > 0 ? bpms[bpms.length >> 1] : null;
      }
    } catch {
      // Fall back to Song Sections beats
    }
  }

  const effectiveBeats = beatTimesSec.length > 0 ? beatTimesSec : [...(opts.fallbackBeats ?? [])];

  let existingMood: "high" | "mid" | "low" | null = null;
  let existingPhrases: PhrasePreviewItem[] = [];
  let isMasked = false;
  try {
    const extParsed = parseAnlzFile(await readFile(scan.match.extPath));
    const pssiTag = extParsed.tags.find((t) => t.fourcc === "PSSI");
    if (pssiTag) {
      const parsedPssi = parsePssiTag(pssiTag.raw);
      isMasked = parsedPssi.masked;
      existingMood = parsedPssi.mood === 1 ? "high" : parsedPssi.mood === 3 ? "low" : "mid";
      existingPhrases = parsedPssi.entries.map((entry) => ({
        index: entry.index,
        beat: entry.beat,
        timeSec: beatNumberToTimeSec(entry.beat, effectiveBeats, rekordboxBpm ?? opts.fallbackBpm),
        label: formatRekordboxPhraseLabel(parsedPssi.mood, entry),
      }));
    }
  } catch {
    // Keep empty existingPhrases if EXT lacks valid PSSI
  }

  const mapped = mapSectionsToRekordboxPhrases({
    sections: opts.sections,
    beatTimesSec: effectiveBeats,
    durationSec: opts.durationSec,
    bpm: rekordboxBpm ?? opts.fallbackBpm,
    mood: plannedMoodNum,
  });

  const plannedPhrases: PhrasePreviewItem[] = mapped.entries.map((entry, idx) => ({
    index: entry.index,
    beat: entry.beat,
    timeSec: beatNumberToTimeSec(entry.beat, effectiveBeats, rekordboxBpm ?? opts.fallbackBpm),
    label: formatRekordboxPhraseLabel(mapped.mood, entry),
    sourceLabel: mapped.sourceLabels[idx],
  }));

  return {
    ...baseResult,
    found: true,
    extPath: scan.match.extPath,
    datPath: scan.match.datPath,
    storedPath: scan.match.storedPath,
    matchType: scan.match.matchType,
    duplicateCandidates: scan.match.duplicateCandidates,
    hasRekordboxGrid,
    rekordboxBeatCount: beatTimesSec.length,
    rekordboxBpm,
    existingMood,
    existingPhrases,
    plannedPhrases,
    plannedMood,
    isMasked,
  };
}

/**
 * Updates (or inserts) the `PSSI` Song Structure tag inside a Rekordbox 6/7 `ANLZ0000.EXT` file,
 * creating a `.bak` backup on first write and preserving all other tags byte-for-byte.
 */
export async function writeRekordboxSongStructure(opts: {
  extPath: string;
  datPath?: string | null;
  sections: readonly Section[];
  fallbackBeats?: readonly number[];
  fallbackBpm?: number | null;
  durationSec: number;
  mood?: RekordboxMood;
}): Promise<WritePssiResult> {
  const extRaw = await readFile(opts.extPath);
  const parsedExt = parseAnlzFile(extRaw);

  // Prefer Rekordbox's own PQTZ beat grid from companion .DAT so phrase boundaries align 100% with Rekordbox's grid.
  let beatTimesSec: number[] = [];
  let usedRekordboxGrid = false;
  if (opts.datPath && existsSync(opts.datPath)) {
    try {
      const datParsed = parseAnlzFile(await readFile(opts.datPath));
      const pqtz = readPqtzBeats(datParsed);
      if (pqtz.length > 0) {
        beatTimesSec = pqtz.map((b) => b.timeSec);
        usedRekordboxGrid = true;
      }
    } catch {
      // Fall back to Song Sections beats
    }
  }
  if (beatTimesSec.length === 0 && opts.fallbackBeats && opts.fallbackBeats.length > 0) {
    beatTimesSec = [...opts.fallbackBeats];
  }

  // Preserve masking convention (local Rekordbox 6/7 library is plaintext; USB export is XOR-masked) and lighting bank.
  const existingIdx = parsedExt.tags.findIndex((t) => t.fourcc === "PSSI");
  let masked = false;
  let bank = 0;
  if (existingIdx >= 0) {
    try {
      const prev = parsePssiTag(parsedExt.tags[existingIdx].raw);
      masked = prev.masked;
      bank = prev.bank;
    } catch {
      // Keep safe plaintext default
    }
  }

  const mapped = mapSectionsToRekordboxPhrases({
    sections: opts.sections,
    beatTimesSec,
    durationSec: opts.durationSec,
    bpm: opts.fallbackBpm,
    mood: opts.mood ?? 2,
  });

  const pssiRaw = buildPssiTag({
    mood: mapped.mood,
    endBeat: mapped.endBeat,
    entries: mapped.entries,
    bank,
    masked,
  });

  const pssiTag: AnlzTagRecord = {
    fourcc: "PSSI",
    lenHeader: 32,
    lenTag: pssiRaw.length,
    raw: pssiRaw,
  };

  if (existingIdx >= 0) {
    parsedExt.tags[existingIdx] = pssiTag;
  } else {
    parsedExt.tags.push(pssiTag);
  }

  const outBuf = buildAnlzFile(parsedExt);
  // Sanity-check round-trip parse before touching disk
  parseAnlzFile(outBuf);

  const backupPath = `${opts.extPath}.bak`;
  if (!existsSync(backupPath)) {
    await copyFile(opts.extPath, backupPath);
  }

  const tmpPath = `${opts.extPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, outBuf);
    await rename(tmpPath, opts.extPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }

  return {
    extPath: opts.extPath,
    backupPath,
    phraseCount: mapped.entries.length,
    mood: mapped.mood,
    usedRekordboxGrid,
    masked,
  };
}
