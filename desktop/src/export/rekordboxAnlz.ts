import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { Section } from "../../../src/core/types.js";

/**
 * Rekordbox 6/7 PSSI export XOR obfuscation base mask (19 bytes), documented in pyrekordbox:
 * ASCII "Kanzen-niRikaishita" with 0x80 added to each byte.
 */
export const PSSI_XOR_MASK = Buffer.from("CBE1EEFAE5EEADEEE9D2E9EBE1E9F3E8E9F4E1", "hex");

/** Rekordbox PSSI mood values: 1 = High (EDM/Club), 2 = Mid (Standard), 3 = Low. */
export type RekordboxMood = 1 | 2 | 3;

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
  return bytes.toString("utf16le").replace(/\0+$/, "");
}

/** Extracts the track path from a parsed ANLZ file's PPTH tag. */
export function readPpthPath(parsed: ParsedAnlzFile): string | null {
  const tag = parsed.tags.find((t) => t.fourcc === "PPTH");
  return tag ? decodePpthTag(tag.raw) : null;
}

/** Reads only the leading header + PPTH tag from an ANLZ file for fast library scanning. */
export async function readPpthFast(filePath: string): Promise<string | null> {
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (bytesRead < 28 || buf.toString("ascii", 0, 4) !== "PMAI") return null;
    const lenHeader = buf.readUInt32BE(4);
    if (lenHeader + 16 > bytesRead) return null;
    if (buf.toString("ascii", lenHeader, lenHeader + 4) !== "PPTH") return null;
    const tagLen = buf.readUInt32BE(lenHeader + 8);
    if (lenHeader + tagLen <= bytesRead) {
      return decodePpthTag(buf.subarray(lenHeader, lenHeader + tagLen));
    }
    // Very long path (> 4 KB): fall back to full read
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

/** Parses a PSSI (Song Structure) tag, automatically handling both plaintext and XOR-masked forms. */
export function parsePssiTag(tagRaw: Buffer): ParsedPssi {
  if (tagRaw.length < 32 || tagRaw.toString("ascii", 0, 4) !== "PSSI") {
    throw new Error("Invalid PSSI tag.");
  }
  const buf = Buffer.from(tagRaw);
  const version = buf.readUInt16BE(12);
  const lenEntryBytes = buf.readUInt16BE(14);
  const lenEntries = buf.readUInt16BE(16);
  const rawMood = buf.readUInt16BE(18);
  const masked = rawMood < 1 || rawMood > 3;
  if (masked) {
    xorPssiPayload(buf, version, lenEntries);
  }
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
  return { version, mood, endBeat, bank, masked, entries };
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
  let s = p.replace(/\\/g, "/").trim();
  // Rekordbox sometimes stores Windows paths with a leading slash: "/C:/Users/..."
  if (/^\/[a-zA-Z]:\//.test(s)) s = s.slice(1);
  // Collapse duplicate slashes
  s = s.replace(/\/+/g, "/");
  return s.toLowerCase();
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
}): { mood: RekordboxMood; endBeat: number; entries: PssiPhraseEntry[] } {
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
  }

  if (entries.length === 0) {
    entries.push({ index: 1, beat: 1, kind: 1 });
  }

  const lastSecEnd = opts.sections[opts.sections.length - 1]?.end ?? opts.durationSec;
  const endBeat = Math.max(entries[entries.length - 1].beat + 1, Math.min(maxBeat + 1, nearestBeatNumber(lastSecEnd, beats)));

  return { mood, endBeat, entries };
}

/** Standard local Rekordbox 6/7 USBANLZ folders for the current OS. */
export function defaultRekordboxAnlzRoots(): string[] {
  const roots: string[] = [];
  if (process.platform === "win32") {
    const appData = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
    roots.push(join(appData, "Pioneer", "rekordbox", "share", "PIONEER", "USBANLZ"));
  } else if (process.platform === "darwin") {
    roots.push(join(homedir(), "Library", "Pioneer", "rekordbox", "share", "PIONEER", "USBANLZ"));
  }
  return roots;
}

/**
 * Scans Rekordbox's `USBANLZ` directory tree for the `ANLZ*.EXT` file whose `PPTH` tag matches `audioFilePath`.
 * Reads only the leading 4 KB header of each `.EXT` file for fast scanning.
 */
export async function findTrackAnlzFiles(audioFilePath: string, searchRoots: readonly string[]): Promise<TrackAnlzMatch | null> {
  const targetNorm = normalizeTrackPath(resolve(audioFilePath));

  const walk = async (dir: string, depth: number): Promise<TrackAnlzMatch | null> => {
    if (depth > 4 || !existsSync(dir)) return null;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        const hit = await walk(full, depth + 1);
        if (hit) return hit;
      } else if (/^ANLZ\d+\.EXT$/i.test(entry.name)) {
        const stored = await readPpthFast(full);
        if (stored && normalizeTrackPath(stored) === targetNorm) {
          const datCandidate = join(dirname(full), entry.name.replace(/\.EXT$/i, ".DAT"));
          return {
            extPath: full,
            datPath: existsSync(datCandidate) ? datCandidate : null,
            storedPath: stored,
          };
        }
      }
    }
    return null;
  };

  for (const root of searchRoots) {
    const found = await walk(root, 0);
    if (found) return found;
  }
  return null;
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
