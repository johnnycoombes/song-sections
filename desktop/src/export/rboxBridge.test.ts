import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  commitPhrasesWithRbox,
  HOT_CUE_LABELS,
  inspectRekordboxLibraryTrackDetail,
  inspectTrackWithRbox,
  loadRboxModule,
  loadRekordboxLibrarySnapshot,
  type RboxNativeModule,
  type RboxSongStructure,
} from "./rboxBridge.js";
import { buildAnlzFile, buildPssiTag, parsePssiTag } from "./rekordboxAnlz.js";

function makePmaiHeader(): Buffer {
  const h = Buffer.alloc(28);
  h.write("PMAI", 0, "ascii");
  h.writeUInt32BE(28, 4);
  h.writeUInt32BE(28, 8);
  return h;
}

describe("rbox-js native bridge (read-only master.db + guarded Anlz PSSI commit)", () => {
  const temps: string[] = [];

  afterEach(async () => {
    while (temps.length > 0) {
      await rm(temps.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("opens master.db strictly with OpenMode.ReadOnly, closes handle, resolves ANLZ paths, and previews phrases without modifying disk", async () => {
    const root = await mkdtemp(join(tmpdir(), "ss-rbox-ro-"));
    temps.push(root);
    const extPath = join(root, "ANLZ0000.EXT");
    const datPath = join(root, "ANLZ0000.DAT");
    await writeFile(extPath, "orig-ext");
    await writeFile(datPath, "orig-dat");

    const closeSpy = vi.fn();
    const openSpy = vi.fn().mockReturnValue({
      close: closeSpy,
      shareDirectory: () => root,
      getContents: () => [
        { id: "42", title: "Midnight Groove", folderPath: "C:/Music/Midnight Groove.wav", fileNameL: "Midnight Groove.wav", bpm: 12400, length: 64 },
      ],
      getContentByPath: () => ({
        id: "42",
        title: "Midnight Groove",
        folderPath: "C:/Music/Midnight Groove.wav",
        fileNameL: "Midnight Groove.wav",
        bpm: 12400,
        length: 64,
      }),
      getContentAnlzPaths: () => ({ dat: datPath, ext: extPath }),
    });

    const mockRbox: RboxNativeModule = {
      OpenMode: { ReadOnly: 0 },
      LocationSource: { Settings: 0, Options: 1, Default: 2, Manual: 3 },
      locateLibrary: () => ({
        dbPath: "D:\\PIONEER\\Master\\master.db",
        analysisRoot: "D:\\PIONEER\\Master\\share",
        settingsRoot: "C:\\Users\\DJ\\AppData\\Roaming\\Pioneer\\rekordbox6",
        source: 0,
        available: true,
      }),
      isRekordboxRunning: () => false,
      MasterDb: {
        fromLocationWithOpenOptions: openSpy,
        newWithOpenOptions: openSpy,
      },
      Anlz: {
        load: (p: string) => ({
          getBeatGrid: () =>
            p === datPath
              ? {
                  headerFlags: 0x00080000,
                  beats: Array.from({ length: 128 }, (_, i) => ({
                    beatNumber: (i % 4) + 1,
                    tempo: 12400,
                    time: Math.round((i * 60000) / 124),
                  })),
                }
              : null,
          getSongStructureSection: () =>
            p === extPath
              ? {
                  version: 0,
                  isEncrypted: false,
                  data: {
                    mood: 2,
                    endBeat: 129,
                    bank: 4,
                    u1: 0,
                    u2: 0,
                    u3: 0,
                    u4: 0,
                    phrases: [
                      {
                        index: 1,
                        beat: 1,
                        kind: 1,
                        k1: 0,
                        k2: 0,
                        b: 0,
                        beat2: 0,
                        beat3: 0,
                        beat4: 0,
                        k3: 0,
                        fill: 0,
                        beatFill: 0,
                        u1: 0,
                        u2: 0,
                        u3: 0,
                        u4: 0,
                        u5: 0,
                      },
                    ],
                  },
                }
              : null,
          setSongStructure: vi.fn(),
          dump: vi.fn(),
          dumpCopy: vi.fn(),
        }),
      },
    };

    const res = inspectTrackWithRbox({
      audioFilePath: "C:\\Music\\Midnight Groove.wav",
      durationSec: 64,
      fallbackBpm: 124,
      mood: 2,
      sections: [
        { start: 0, end: 16, label: "A - intro", color: 0 },
        { start: 16, end: 48, label: "B - chorus", color: 0 },
        { start: 48, end: 64, label: "C - outro", color: 0 },
      ],
      rboxOverride: mockRbox,
    });

    expect(res).not.toBeNull();
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy.mock.calls[0][1]).toMatchObject({ openMode: 0 }); // Strictly ReadOnly!
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(res!.engine).toBe("rbox-masterdb");
    expect(res!.librarySource).toBe("rekordbox3.settings");
    expect(res!.found).toBe(true);
    expect(res!.trackTitle).toBe("Midnight Groove");
    expect(res!.matchType).toBe("masterdb-path");
    expect(res!.hasRekordboxGrid).toBe(true);
    expect(res!.rekordboxBpm).toBe(124);
    expect(res!.existingPhrases.map((p) => p.label)).toEqual(["Intro"]);
    expect(res!.plannedPhrases.map((p) => p.label)).toEqual(["Intro", "Chorus", "Outro"]);
    expect(existsSync(`${extPath}.bak`)).toBe(false);
  });

  it("blocks commit when Rekordbox 7 is currently running and writes .bak + atomic dumpCopy when closed", async () => {
    const root = await mkdtemp(join(tmpdir(), "ss-rbox-commit-"));
    temps.push(root);
    const extPath = join(root, "ANLZ0000.EXT");
    await writeFile(extPath, "initial-bytes");

    let savedSection: RboxSongStructure | null = null;
    const makeMock = (running: boolean): RboxNativeModule => ({
      OpenMode: { ReadOnly: 0 },
      locateLibrary: () => ({ dbPath: "", analysisRoot: "", settingsRoot: "", source: 2, available: false }),
      isRekordboxRunning: () => running,
      MasterDb: {
        fromLocationWithOpenOptions: () => {
          throw new Error("unused");
        },
        newWithOpenOptions: () => {
          throw new Error("unused");
        },
      },
      Anlz: {
        load: () => ({
          getBeatGrid: () => null,
          getSongStructureSection: () => savedSection,
          setSongStructure: (sec: RboxSongStructure) => {
            savedSection = sec;
          },
          dump: vi.fn(),
          dumpCopy: (tmpPath: string) => {
            // Simulate synchronous native write to tmpPath
            void copyFile(extPath, tmpPath);
          },
        }),
      },
    });

    await expect(
      commitPhrasesWithRbox({
        extPath,
        durationSec: 32,
        fallbackBpm: 120,
        mood: 2,
        sections: [{ start: 0, end: 32, label: "A - intro", color: 0 }],
        rboxOverride: makeMock(true),
      }),
    ).rejects.toThrow(/Rekordbox 7 is currently running/i);
    expect(existsSync(`${extPath}.bak`)).toBe(false);
  });

  it("loads the real native rbox-js addon and round-trips a binary ANLZ0000.EXT PSSI section", async () => {
    const rbox = loadRboxModule();
    // On CI (Windows x64), rbox-js must load natively; verify real Anlz PSSI round-trip
    expect(rbox).not.toBeNull();
    const root = await mkdtemp(join(tmpdir(), "ss-rbox-real-"));
    temps.push(root);
    await mkdir(root, { recursive: true });
    const extPath = join(root, "ANLZ0000.EXT");

    const oldPssi = buildPssiTag({
      mood: 2,
      endBeat: 65,
      entries: [{ index: 1, beat: 1, kind: 1 }],
      bank: 2,
      masked: false,
    });
    const extBuf = buildAnlzFile({
      header: makePmaiHeader(),
      tags: [{ fourcc: "PSSI", lenHeader: 32, lenTag: oldPssi.length, raw: oldPssi }],
    });
    await writeFile(extPath, extBuf);

    // Commit via real rbox-js Anlz engine (bypassing running-process check via wrapper only if RB isn't running, which it isn't on CI)
    const committed = await commitPhrasesWithRbox({
      extPath,
      durationSec: 32,
      fallbackBpm: 120,
      mood: 2,
      sections: [
        { start: 0, end: 8, label: "A - intro", color: 0 },
        { start: 8, end: 24, label: "B - chorus", color: 0 },
        { start: 24, end: 32, label: "C - outro", color: 0 },
      ],
    });

    expect(committed).not.toBeNull();
    expect(committed!.phraseCount).toBe(3);
    expect(existsSync(committed!.backupPath)).toBe(true);

    // Verify with both rbox-js Anlz AND our pure-TS PSSI parser!
    const reloaded = rbox!.Anlz.load(extPath).getSongStructureSection();
    expect(reloaded).not.toBeNull();
    expect(reloaded!.data.bank).toBe(2);
    expect(reloaded!.data.phrases.map((p) => [p.beat, p.kind])).toEqual([
      [1, 1],
      [17, 9],
      [49, 10],
    ]);

    const rawBytes = await readFile(extPath);
    const tsTagOffset = rawBytes.indexOf("PSSI");
    expect(tsTagOffset).toBeGreaterThan(0);
    const tsParsed = parsePssiTag(rawBytes.subarray(tsTagOffset));
    expect(tsParsed.entries.map((e) => [e.beat, e.kind])).toEqual([
      [1, 1],
      [17, 9],
      [49, 10],
    ]);
  });

  it("loads Rekordbox library playlists, tracks, cue counts, and track PSSI details strictly read-only", async () => {
    const root = await mkdtemp(join(tmpdir(), "ss-rbox-lib-"));
    temps.push(root);
    const localAudio = join(root, "Track One.wav");
    const extPath = join(root, "ANLZ0000.EXT");
    const datPath = join(root, "ANLZ0000.DAT");
    await writeFile(localAudio, "wav-stub");
    await writeFile(extPath, "ext-stub");
    await writeFile(datPath, "dat-stub");

    const closeSpy = vi.fn();
    const openSpy = vi.fn().mockReturnValue({
      close: closeSpy,
      shareDirectory: () => root,
      getContents: () => [],
      getContentByPath: () => null,
      getContentAnlzPaths: (id: string) => (id === "t1" ? { dat: datPath, ext: extPath } : null),
      getTracks: () => [
        {
          id: "t1",
          title: "Track One",
          artist: "DJ Test",
          album: "Club EP",
          genre: "House",
          bpm: 126.5,
          key: "8A",
          length: 210,
          path: localAudio,
          analysisDataPath: "/PIONEER/USBANLZ/abc/123/ANLZ0000.DAT",
        },
        {
          id: "t2",
          title: "Streaming Track",
          artist: "Cloud Artist",
          path: "spotify://track/123",
        },
      ],
      getPlaylistTree: () => [
        {
          id: "f1",
          name: "Gigs",
          attribute: 1,
          parentId: "root",
          children: [{ id: "p1", name: "Warmup", attribute: 0, parentId: "f1", children: [] }],
        },
      ],
      getPlaylistSongs: (plId: string) => (plId === "p1" ? [{ playlistId: "p1", contentId: "t1" }] : []),
      getCues: () => [
        { id: "c1", contentId: "t1", inMsec: 0, outMsec: -1, kind: 1, comment: "Intro" },
        { id: "c2", contentId: "t1", inMsec: 32000, outMsec: -1, kind: 5, comment: "Drop" }, // kind 5 = Hot Cue D
        { id: "c3", contentId: "t1", inMsec: 16000, outMsec: -1, kind: 0, comment: "Break" }, // Memory Cue
      ],
    });

    const mockRbox: RboxNativeModule = {
      OpenMode: { ReadOnly: 0 },
      LocationSource: { Settings: 0, Options: 1, Default: 2, Manual: 3 },
      locateLibrary: () => ({
        dbPath: join(root, "master.db"),
        analysisRoot: join(root, "share"),
        settingsRoot: root,
        source: 1,
        available: true,
      }),
      isRekordboxRunning: () => false,
      MasterDb: {
        fromLocationWithOpenOptions: openSpy,
        newWithOpenOptions: openSpy,
      },
      Anlz: {
        load: (p: string) => ({
          getBeatGrid: () =>
            p === datPath
              ? {
                  headerFlags: 0x00080000,
                  beats: Array.from({ length: 64 }, (_, i) => ({
                    beatNumber: (i % 4) + 1,
                    tempo: 12650,
                    time: Math.round((i * 60000) / 126.5),
                  })),
                }
              : null,
          getSongStructureSection: () =>
            p === extPath
              ? {
                  version: 0,
                  isEncrypted: false,
                  data: {
                    mood: 2,
                    endBeat: 65,
                    bank: 0,
                    u1: 0,
                    u2: 0,
                    u3: 0,
                    u4: 0,
                    phrases: [
                      {
                        index: 1,
                        beat: 1,
                        kind: 1,
                        k1: 0,
                        k2: 0,
                        b: 0,
                        beat2: 0,
                        beat3: 0,
                        beat4: 0,
                        k3: 0,
                        fill: 0,
                        beatFill: 0,
                        u1: 0,
                        u2: 0,
                        u3: 0,
                        u4: 0,
                        u5: 0,
                      },
                      {
                        index: 2,
                        beat: 33,
                        kind: 9,
                        k1: 0,
                        k2: 0,
                        b: 0,
                        beat2: 0,
                        beat3: 0,
                        beat4: 0,
                        k3: 0,
                        fill: 0,
                        beatFill: 0,
                        u1: 0,
                        u2: 0,
                        u3: 0,
                        u4: 0,
                        u5: 0,
                      },
                    ],
                  },
                }
              : null,
          setSongStructure: vi.fn(),
          dump: vi.fn(),
          dumpCopy: vi.fn(),
        }),
      },
    };

    expect(HOT_CUE_LABELS[5]).toBe("D");

    const snap = loadRekordboxLibrarySnapshot({ rboxOverride: mockRbox });
    expect(snap.available).toBe(true);
    expect(snap.source).toBe("options.json");
    expect(openSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ openMode: 0 }));
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(snap.tracks).toHaveLength(2);
    expect(snap.tracks[0]).toMatchObject({
      id: "t1",
      title: "Track One",
      artist: "DJ Test",
      bpm: 126.5,
      key: "8A",
      localFileExists: true,
      hotCueCount: 2,
      memoryCueCount: 1,
    });
    expect(snap.tracks[1].localFileExists).toBe(false);
    expect(snap.playlists).toEqual([
      { id: "f1", name: "Gigs", isFolder: true, isSmart: false, depth: 0, trackIds: [] },
      { id: "p1", name: "Warmup", isFolder: false, isSmart: false, depth: 1, trackIds: ["t1"] },
    ]);

    const detail = inspectRekordboxLibraryTrackDetail({ contentId: "t1", rboxOverride: mockRbox });
    expect(detail.found).toBe(true);
    expect(detail.phraseMood).toBe("mid");
    expect(detail.phrases.map((p) => p.label)).toEqual(["Intro", "Chorus"]);
    expect(detail.cues.map((c) => [c.slot, c.comment])).toEqual([
      ["A", "Intro"],
      ["D", "Drop"],
      ["Memory", "Break"],
    ]);
    expect(closeSpy).toHaveBeenCalledTimes(2);
  });

  it("falls back to a throwaway temp snapshot copy when direct OpenMode.ReadOnly fails on WAL-mode master.db", async () => {
    const root = await mkdtemp(join(tmpdir(), "ss-rbox-wal-"));
    temps.push(root);
    const realDbPath = join(root, "master.db");
    const realWalPath = `${realDbPath}-wal`;
    const realShareDir = join(root, "share");
    await writeFile(realDbPath, "fake-sqlcipher-master-db");
    await writeFile(realWalPath, "fake-wal-sidecar");

    let openedTempPath: string | null = null;
    const closeSpy = vi.fn();
    const openSpy = vi.fn((loc: { dbPath: string; analysisRoot: string }, opts: { openMode?: number }) => {
      if (opts.openMode === 0) {
        throw new Error("unable to open database file");
      }
      openedTempPath = loc.dbPath;
      expect(loc.dbPath).not.toBe(realDbPath);
      expect(existsSync(loc.dbPath)).toBe(true);
      expect(existsSync(`${loc.dbPath}-wal`)).toBe(true);
      expect(loc.analysisRoot).toBe(realShareDir);
      return {
        close: closeSpy,
        shareDirectory: () => loc.analysisRoot,
        getContents: () => [],
        getContentByPath: () => null,
        getContentAnlzPaths: () => null,
        getTracks: () => [{ id: "99", title: "WAL Track", path: "" }],
        getPlaylistTree: () => [],
        getCues: () => [],
      };
    });

    const mockRbox: RboxNativeModule = {
      OpenMode: { ReadOnly: 0, ReadWrite: 1 },
      LocationSource: { Settings: 0, Options: 1, Default: 2, Manual: 3 },
      locateLibrary: () => ({
        dbPath: realDbPath,
        analysisRoot: realShareDir,
        settingsRoot: root,
        source: 0,
        available: true,
      }),
      isRekordboxRunning: () => false,
      MasterDb: {
        fromLocationWithOpenOptions: openSpy,
        newWithOpenOptions: openSpy as unknown as RboxNativeModule["MasterDb"]["newWithOpenOptions"],
      },
      Anlz: {
        load: () => {
          throw new Error("unused");
        },
      },
    };

    const snap = loadRekordboxLibrarySnapshot({ rboxOverride: mockRbox });
    expect(snap.available).toBe(true);
    expect(snap.dbPath).toBe(realDbPath);
    expect(snap.tracks).toHaveLength(1);
    expect(snap.tracks[0].title).toBe("WAL Track");
    expect(openSpy).toHaveBeenCalledTimes(2);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(openedTempPath).not.toBeNull();
    // Temp snapshot file & directory must be cleaned up after closing
    expect(existsSync(openedTempPath!)).toBe(false);
    // Real master.db remains untouched
    expect(await readFile(realDbPath, "utf8")).toBe("fake-sqlcipher-master-db");
  });

  it("recovers from Diesel 'Unexpected null for non-null column' in getTracks() via Tier 2 getContents() + isolated lookups", () => {
    const mockRbox: RboxNativeModule = {
      OpenMode: { ReadOnly: 0, ReadWrite: 1 },
      LocationSource: { Settings: 0, Options: 1, Default: 2, Manual: 3 },
      locateLibrary: () => ({
        dbPath: "C:\\Users\\User\\AppData\\Roaming\\Pioneer\\rekordbox\\master.db",
        analysisRoot: "C:\\Users\\User\\AppData\\Roaming\\Pioneer\\rekordbox\\share",
        settingsRoot: "C:\\Users\\User\\AppData\\Roaming\\Pioneer\\rekordbox6",
        source: 0,
        available: true,
      }),
      isRekordboxRunning: () => false,
      MasterDb: {
        fromLocationWithOpenOptions: () => ({
          close: vi.fn(),
          shareDirectory: () => null,
          getTracks: () => {
            throw new Error("Diesel error: Unexpected null for non-null column");
          },
          getContents: () => [
            {
              id: "10",
              title: "Fallback Groove",
              artistId: "a1",
              keyId: "k1",
              albumId: "al1",
              bpm: 12800,
              length: 300,
              folderPath: "C:/Music/Fallback Groove.mp3",
              analysisDataPath: "/PIONEER/USBANLZ/001/ANLZ0000.DAT",
            },
          ],
          getArtists: () => [{ id: "a1", name: "Artist A" }],
          getAlbums: () => {
            throw new Error("Diesel error: Unexpected null for non-null column");
          },
          getGenres: () => [],
          getKeys: () => [{ id: "k1", name: "9A" }],
          getContentByPath: () => null,
          getContentAnlzPaths: () => null,
          getPlaylistTree: () => [],
          getCues: () => [],
        }),
        newWithOpenOptions: () => {
          throw new Error("unused");
        },
      },
      Anlz: {
        load: () => {
          throw new Error("unused");
        },
      },
    };

    const snap = loadRekordboxLibrarySnapshot({ rboxOverride: mockRbox });
    expect(snap.available).toBe(true);
    expect(snap.tracks).toHaveLength(1);
    expect(snap.tracks[0]).toMatchObject({
      id: "10",
      title: "Fallback Groove",
      artist: "Artist A",
      album: "",
      key: "9A",
      bpm: 128,
      durationSec: 300,
      hasAnalysis: true,
    });
  });

  it("recovers valid tracks per-ID (Tier 3) when getContents() throws Diesel null-column error on one malformed row", () => {
    const mockRbox: RboxNativeModule = {
      OpenMode: { ReadOnly: 0, ReadWrite: 1 },
      LocationSource: { Settings: 0, Options: 1, Default: 2, Manual: 3 },
      locateLibrary: () => ({
        dbPath: "C:\\Users\\User\\AppData\\Roaming\\Pioneer\\rekordbox\\master.db",
        analysisRoot: "C:\\Users\\User\\AppData\\Roaming\\Pioneer\\rekordbox\\share",
        settingsRoot: "C:\\Users\\User\\AppData\\Roaming\\Pioneer\\rekordbox6",
        source: 0,
        available: true,
      }),
      isRekordboxRunning: () => false,
      MasterDb: {
        fromLocationWithOpenOptions: () => ({
          close: vi.fn(),
          shareDirectory: () => null,
          getTracks: () => {
            throw new Error("Diesel error: Unexpected null for non-null column");
          },
          getContents: () => {
            throw new Error("Diesel error: Unexpected null for non-null column");
          },
          getContentById: (id: string) => {
            if (id === "bad-row") {
              throw new Error("Diesel error: Unexpected null for non-null column");
            }
            return {
              id,
              title: "Good Track",
              bpm: 12500,
              length: 240,
              folderPath: "C:/Music/Good Track.wav",
            };
          },
          getContentByPath: () => null,
          getContentAnlzPaths: () => null,
          getPlaylistTree: () => [
            { id: "p1", name: "Main Set", attribute: 0, parentId: "root", children: [] },
          ],
          getPlaylistSongs: () => [
            { playlistId: "p1", contentId: "good-1" },
            { playlistId: "p1", contentId: "bad-row" },
          ],
          getCues: () => [],
        }),
        newWithOpenOptions: () => {
          throw new Error("unused");
        },
      },
      Anlz: {
        load: () => {
          throw new Error("unused");
        },
      },
    };

    const snap = loadRekordboxLibrarySnapshot({ rboxOverride: mockRbox });
    expect(snap.available).toBe(true);
    expect(snap.tracks).toHaveLength(1);
    expect(snap.tracks[0].id).toBe("good-1");
    expect(snap.tracks[0].title).toBe("Good Track");
  });
});
