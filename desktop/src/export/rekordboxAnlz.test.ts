import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAnlzFile,
  buildPssiTag,
  discoverRekordboxAnlzRoots,
  extractNormalizedFilename,
  findTrackAnlzFiles,
  inspectRekordboxTrack,
  mapSectionsToRekordboxPhrases,
  parseAnlzFile,
  parsePssiTag,
  parseRekordboxOptionsJson,
  parseRekordboxSettingsXml,
  readPpthFast,
  readPqtzBeats,
  writeRekordboxSongStructure,
} from "./rekordboxAnlz.js";

function makePmaiHeader(): Buffer {
  const h = Buffer.alloc(28);
  h.write("PMAI", 0, "ascii");
  h.writeUInt32BE(28, 4);
  h.writeUInt32BE(28, 8);
  return h;
}

function makePpthTag(pathStr: string): Buffer {
  const utf16 = Buffer.from(pathStr + "\0", "utf16le");
  utf16.swap16(); // UTF-16BE
  const lenHeader = 16;
  const lenTag = lenHeader + utf16.length;
  const buf = Buffer.alloc(lenTag);
  buf.write("PPTH", 0, "ascii");
  buf.writeUInt32BE(lenHeader, 4);
  buf.writeUInt32BE(lenTag, 8);
  buf.writeUInt32BE(utf16.length, 12);
  utf16.copy(buf, lenHeader);
  return buf;
}

function makePqtzTag(beats: Array<{ beatInBar: number; bpm: number; timeMs: number }>): Buffer {
  const lenHeader = 24;
  const lenTag = lenHeader + beats.length * 8;
  const buf = Buffer.alloc(lenTag);
  buf.write("PQTZ", 0, "ascii");
  buf.writeUInt32BE(lenHeader, 4);
  buf.writeUInt32BE(lenTag, 8);
  buf.writeUInt32BE(0x00080000, 16);
  buf.writeUInt32BE(beats.length, 20);
  beats.forEach((b, i) => {
    const off = lenHeader + i * 8;
    buf.writeUInt16BE(b.beatInBar, off);
    buf.writeUInt16BE(Math.round(b.bpm * 100), off + 2);
    buf.writeUInt32BE(b.timeMs, off + 4);
  });
  return buf;
}

function makeDummyTag(fourcc: string, payload: Buffer): Buffer {
  const lenHeader = 16;
  const lenTag = lenHeader + payload.length;
  const buf = Buffer.alloc(lenTag);
  buf.write(fourcc, 0, "ascii");
  buf.writeUInt32BE(lenHeader, 4);
  buf.writeUInt32BE(lenTag, 8);
  payload.copy(buf, lenHeader);
  return buf;
}

describe("Rekordbox 7 ANLZ PSSI Song Structure reader and writer", () => {
  const temps: string[] = [];

  afterEach(async () => {
    while (temps.length > 0) {
      await rm(temps.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("round-trips both plaintext and XOR-masked PSSI tags byte-accurately", () => {
    const entries = [
      { index: 1, beat: 1, kind: 1 },
      { index: 2, beat: 17, kind: 2 },
      { index: 3, beat: 49, kind: 9 },
      { index: 4, beat: 81, kind: 10 },
    ];

    const plain = buildPssiTag({ mood: 2, endBeat: 97, entries, bank: 3, masked: false });
    expect(plain.length).toBe(32 + 4 * 24);
    const parsedPlain = parsePssiTag(plain);
    expect(parsedPlain.masked).toBe(false);
    expect(parsedPlain.mood).toBe(2);
    expect(parsedPlain.endBeat).toBe(97);
    expect(parsedPlain.bank).toBe(3);
    expect(parsedPlain.entries.map((e) => [e.index, e.beat, e.kind])).toEqual([
      [1, 1, 1],
      [2, 17, 2],
      [3, 49, 9],
      [4, 81, 10],
    ]);

    const masked = buildPssiTag({ mood: 2, endBeat: 97, entries, bank: 3, masked: true });
    // Masked mood bytes must not read as plaintext 1..3
    expect(masked.readUInt16BE(18)).not.toBe(2);
    const parsedMasked = parsePssiTag(masked);
    expect(parsedMasked.masked).toBe(true);
    expect(parsedMasked.mood).toBe(2);
    expect(parsedMasked.endBeat).toBe(97);
    expect(parsedMasked.bank).toBe(3);
    expect(parsedMasked.entries.map((e) => [e.index, e.beat, e.kind])).toEqual([
      [1, 1, 1],
      [2, 17, 2],
      [3, 49, 9],
      [4, 81, 10],
    ]);
  });

  it("maps Song Sections labels into Rekordbox Mid and High mood phrase kinds aligned to beats", () => {
    const beatTimes = Array.from({ length: 128 }, (_, i) => i * 0.5); // 120 BPM
    const sections = [
      { start: 0, end: 8, label: "A - intro", color: 0 },
      { start: 8, end: 24, label: "B - verse", color: 0 },
      { start: 24, end: 40, label: "C - chorus", color: 0 },
      { start: 40, end: 48, label: "B′ - verse", color: 0 },
      { start: 48, end: 56, label: "D - bridge", color: 0 },
      { start: 56, end: 64, label: "E - outro", color: 0 },
    ];

    const mid = mapSectionsToRekordboxPhrases({ sections, beatTimesSec: beatTimes, durationSec: 64, mood: 2 });
    expect(mid.mood).toBe(2);
    // B and B′ share letter B -> both get Verse 1 (kind 2)!
    expect(mid.entries.map((e) => ({ beat: e.beat, kind: e.kind }))).toEqual([
      { beat: 1, kind: 1 }, // Intro
      { beat: 17, kind: 2 }, // Verse 1 (letter B)
      { beat: 49, kind: 9 }, // Chorus
      { beat: 81, kind: 2 }, // Verse 1 (letter B′)
      { beat: 97, kind: 8 }, // Bridge
      { beat: 113, kind: 10 }, // Outro
    ]);

    const high = mapSectionsToRekordboxPhrases({ sections, beatTimesSec: beatTimes, durationSec: 64, mood: 1 });
    expect(high.mood).toBe(1);
    expect(high.entries.map((e) => e.kind)).toEqual([1, 2, 5, 2, 3, 6]);
  });

  it("parses Rekordbox 6/7 options.json and rekordbox3.settings and extracts Rekordbox 7 ?/filename PPTH", () => {
    const opts = parseRekordboxOptionsJson(
      JSON.stringify({
        options: [
          ["db-path", "D:\\PIONEER\\Master\\master.db"],
          ["analysis-data-root-path", "D:\\PIONEER\\Master\\share"],
        ],
      }),
    );
    expect(opts.dbPath).toBe("D:\\PIONEER\\Master\\master.db");
    expect(opts.analysisDataRootPath).toBe("D:\\PIONEER\\Master\\share");

    const settings = parseRekordboxSettingsXml(
      `<PROPERTIES><VALUE name="masterDbDirectory" val="E:/DJ/PIONEER/Master"/></PROPERTIES>`,
    );
    expect(settings.masterDbDirectory).toBe("E:/DJ/PIONEER/Master");

    expect(extractNormalizedFilename("?/My Track (Extended).mp3")).toBe("my track (extended).mp3");
    expect(extractNormalizedFilename("C:\\Users\\DJ\\Music\\My Track (Extended).mp3")).toBe("my track (extended).mp3");
  });

  it("discovers external Rekordbox 7 library via options.json, matches ?/filename PPTH, disambiguates duplicates, and inspects strictly read-only", async () => {
    const root = await mkdtemp(join(tmpdir(), "ss-rb7-discover-"));
    temps.push(root);

    // Simulated AppData/Roaming/Pioneer with options.json pointing to an external Master DB folder
    const pioneerAppDir = join(root, "AppData", "Pioneer");
    const externalMasterDir = join(root, "ExternalDrive", "PIONEER", "Master");
    const externalShareDir = join(externalMasterDir, "share");
    const usbAnlzRoot = join(externalShareDir, "PIONEER", "USBANLZ");

    await mkdir(join(pioneerAppDir, "rekordboxAgent", "storage"), { recursive: true });
    await mkdir(externalMasterDir, { recursive: true });
    await writeFile(join(externalMasterDir, "master.db"), "stub");
    await writeFile(
      join(pioneerAppDir, "rekordboxAgent", "storage", "options.json"),
      JSON.stringify({
        options: [
          ["db-path", join(externalMasterDir, "master.db")],
          ["analysis-data-root-path", externalShareDir],
        ],
      }),
    );

    const discoveredBefore = await discoverRekordboxAnlzRoots({ pioneerAppDir });
    expect(discoveredBefore.candidateDirs).toContain(usbAnlzRoot);
    expect(discoveredBefore.existingDirs).toEqual([]); // USBANLZ doesn't exist yet

    // Create two same-named tracks in Rekordbox 7 ?/filename format with different durations/BPMs
    const trackDirShort = join(usbAnlzRoot, "0a1", "11111111-short");
    const trackDirRight = join(usbAnlzRoot, "0b2", "22222222-right");
    await mkdir(trackDirShort, { recursive: true });
    await mkdir(trackDirRight, { recursive: true });

    const rb7Ppth = makePpthTag("?/Club Anthem.wav");
    const dummyTag = makeDummyTag("PWV4", Buffer.from([1, 2, 3, 4]));
    const existingPssi = buildPssiTag({
      mood: 2,
      endBeat: 129,
      entries: [
        { index: 1, beat: 1, kind: 1 },
        { index: 2, beat: 33, kind: 9 },
      ],
      masked: false,
    });

    // Short duplicate (100 BPM, ~15s)
    const shortExt = buildAnlzFile({
      header: makePmaiHeader(),
      tags: [{ fourcc: "PPTH", lenHeader: 16, lenTag: rb7Ppth.length, raw: rb7Ppth }],
    });
    const shortPqtz = makePqtzTag(Array.from({ length: 25 }, (_, i) => ({ beatInBar: (i % 4) + 1, bpm: 100, timeMs: i * 600 })));
    const shortDat = buildAnlzFile({
      header: makePmaiHeader(),
      tags: [
        { fourcc: "PPTH", lenHeader: 16, lenTag: rb7Ppth.length, raw: rb7Ppth },
        { fourcc: "PQTZ", lenHeader: 24, lenTag: shortPqtz.length, raw: shortPqtz },
      ],
    });
    await writeFile(join(trackDirShort, "ANLZ0000.EXT"), shortExt);
    await writeFile(join(trackDirShort, "ANLZ0000.DAT"), shortDat);

    // Matching track (120 BPM, 64s, with PWV4 placed before PPTH to test non-first-tag PPTH scan)
    const rightExt = buildAnlzFile({
      header: makePmaiHeader(),
      tags: [
        { fourcc: "PWV4", lenHeader: 16, lenTag: dummyTag.length, raw: dummyTag },
        { fourcc: "PPTH", lenHeader: 16, lenTag: rb7Ppth.length, raw: rb7Ppth },
        { fourcc: "PSSI", lenHeader: 32, lenTag: existingPssi.length, raw: existingPssi },
      ],
    });
    const rightPqtz = makePqtzTag(Array.from({ length: 128 }, (_, i) => ({ beatInBar: (i % 4) + 1, bpm: 120, timeMs: i * 500 })));
    const rightDat = buildAnlzFile({
      header: makePmaiHeader(),
      tags: [
        { fourcc: "PPTH", lenHeader: 16, lenTag: rb7Ppth.length, raw: rb7Ppth },
        { fourcc: "PQTZ", lenHeader: 24, lenTag: rightPqtz.length, raw: rightPqtz },
      ],
    });
    const rightExtPath = join(trackDirRight, "ANLZ0000.EXT");
    await writeFile(rightExtPath, rightExt);
    await writeFile(join(trackDirRight, "ANLZ0000.DAT"), rightDat);

    // Strictly read-only inspection must discover via options.json, pick the 120 BPM / 64s candidate,
    // read existing PSSI, compute planned phrases, and NOT modify or create .bak on disk!
    const audioPath = join(root, "Music", "Club Anthem.wav");
    const inspection = await inspectRekordboxTrack({
      audioFilePath: audioPath,
      pioneerAppDir,
      durationSec: 64,
      fallbackBpm: 120,
      mood: 2,
      sections: [
        { start: 0, end: 16, label: "A - intro", color: 0 },
        { start: 16, end: 48, label: "B - chorus", color: 0 },
        { start: 48, end: 64, label: "C - outro", color: 0 },
      ],
    });

    expect(inspection.libraryFound).toBe(true);
    expect(inspection.librarySource).toBe("options.json");
    expect(inspection.found).toBe(true);
    expect(inspection.matchType).toBe("filename");
    expect(inspection.duplicateCandidates).toBe(2);
    expect(inspection.extPath).toBe(rightExtPath);
    expect(inspection.hasRekordboxGrid).toBe(true);
    expect(inspection.rekordboxBeatCount).toBe(128);
    expect(inspection.rekordboxBpm).toBe(120);
    expect(inspection.existingPhrases.map((p) => p.label)).toEqual(["Intro", "Chorus"]);
    expect(inspection.plannedPhrases.map((p) => p.label)).toEqual(["Intro", "Chorus", "Outro"]);

    // Verify 100% read-only: no .bak created, original .EXT untouched byte-for-byte
    expect(existsSync(`${rightExtPath}.bak`)).toBe(false);
    expect(await readFile(rightExtPath)).toEqual(rightExt);

    // Also verify browsing to parent folder (ExternalDrive/PIONEER/Master) resolves USBANLZ cleanly
    const fromParent = await findTrackAnlzFiles(audioPath, [externalMasterDir], { durationSec: 64, bpm: 120 });
    expect(fromParent?.extPath).toBe(rightExtPath);
  });

  it("locates ANLZ0000.EXT via PPTH, aligns to PQTZ in .DAT, preserves other tags, and writes .bak backup", async () => {
    const root = await mkdtemp(join(tmpdir(), "ss-rb-anlz-"));
    temps.push(root);

    const audioPath = join(root, "Music", "My Song.wav");
    const anlzDir = join(root, "USBANLZ", "P016", "0000875E");
    await mkdir(anlzDir, { recursive: true });

    const extPath = join(anlzDir, "ANLZ0000.EXT");
    const datPath = join(anlzDir, "ANLZ0000.DAT");

    const ppthRaw = makePpthTag(audioPath.replace(/\\/g, "/"));
    const pwv4Payload = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const pwv4Raw = makeDummyTag("PWV4", pwv4Payload);
    const oldPssi = buildPssiTag({ mood: 2, endBeat: 10, entries: [{ index: 1, beat: 1, kind: 1 }], bank: 5, masked: false });

    const extBuf = buildAnlzFile({
      header: makePmaiHeader(),
      tags: [
        { fourcc: "PPTH", lenHeader: 16, lenTag: ppthRaw.length, raw: ppthRaw },
        { fourcc: "PWV4", lenHeader: 16, lenTag: pwv4Raw.length, raw: pwv4Raw },
        { fourcc: "PSSI", lenHeader: 32, lenTag: oldPssi.length, raw: oldPssi },
      ],
    });
    await writeFile(extPath, extBuf);

    const pqtzBeats = Array.from({ length: 64 }, (_, i) => ({
      beatInBar: (i % 4) + 1,
      bpm: 120,
      timeMs: i * 500,
    }));
    const pqtzRaw = makePqtzTag(pqtzBeats);
    const datBuf = buildAnlzFile({
      header: makePmaiHeader(),
      tags: [
        { fourcc: "PPTH", lenHeader: 16, lenTag: ppthRaw.length, raw: ppthRaw },
        { fourcc: "PQTZ", lenHeader: 24, lenTag: pqtzRaw.length, raw: pqtzRaw },
      ],
    });
    await writeFile(datPath, datBuf);

    // Fast PPTH scan and track discovery
    expect(await readPpthFast(extPath)).toBe(audioPath.replace(/\\/g, "/"));
    const found = await findTrackAnlzFiles(audioPath, [join(root, "USBANLZ")]);
    expect(found).not.toBeNull();
    expect(found!.extPath).toBe(extPath);
    expect(found!.datPath).toBe(datPath);
    expect(found!.matchType).toBe("full-path");
    expect(readPqtzBeats(parseAnlzFile(datBuf))).toHaveLength(64);

    // Write new phrases
    const result = await writeRekordboxSongStructure({
      extPath,
      datPath,
      durationSec: 32,
      mood: 2,
      sections: [
        { start: 0, end: 8, label: "A - intro", color: 0 },
        { start: 8, end: 24, label: "B - chorus", color: 0 },
        { start: 24, end: 32, label: "C - outro", color: 0 },
      ],
    });

    expect(result.usedRekordboxGrid).toBe(true);
    expect(result.phraseCount).toBe(3);
    expect(existsSync(result.backupPath)).toBe(true);
    expect(await readFile(result.backupPath)).toEqual(extBuf);

    // Re-parse updated .EXT and confirm PWV4 preserved verbatim and PSSI updated with bank=5 preserved
    const updated = parseAnlzFile(await readFile(extPath));
    expect(updated.tags.map((t) => t.fourcc)).toEqual(["PPTH", "PWV4", "PSSI"]);
    expect(updated.tags[1].raw).toEqual(pwv4Raw);
    const pssi = parsePssiTag(updated.tags[2].raw);
    expect(pssi.bank).toBe(5);
    expect(pssi.entries.map((e) => [e.beat, e.kind])).toEqual([
      [1, 1],
      [17, 9],
      [49, 10],
    ]);
  });
});
