import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { LIVE_PALETTE } from "../../../src/grouping/palette.js";
import type { ExportContext } from "./audio.js";
import {
  buildAbletonAlsXml,
  buildWarpMap,
  exportAbletonLiveProject,
  probeAudioFrames,
  rgbToLiveColorIndex,
} from "./abletonAls.js";

/** Builds a valid minimal 16-bit stereo PCM WAV buffer of `frames` frames at `sampleRate`. */
function makeMinimalWav(frames: number, sampleRate = 44100): Buffer {
  const channels = 2;
  const bitsPerSample = 16;
  const blockAlign = (channels * bitsPerSample) / 8;
  const dataSize = frames * blockAlign;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * blockAlign, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

describe("Ableton Live Set (.als) exporter", () => {
  it("maps exact LIVE_PALETTE colors and nearest non-palette RGBs to valid 0..69 indices", () => {
    const flat = LIVE_PALETTE.flat();
    expect(flat).toHaveLength(70);
    expect(rgbToLiveColorIndex(flat[0])).toBe(0);
    expect(rgbToLiveColorIndex(flat[27])).toBe(27);
    expect(rgbToLiveColorIndex(flat[69])).toBe(69);

    const approx = rgbToLiveColorIndex(0x123456);
    expect(approx).toBeGreaterThanOrEqual(0);
    expect(approx).toBeLessThan(70);
  });

  it("builds strictly monotonic warp markers with a trailing 1/32-beat follower marker", () => {
    const constant = buildWarpMap(120, 120);
    expect(constant.totalBeats).toBeCloseTo(240, 5);
    expect(constant.secToBeat(30)).toBeCloseTo(60, 5);
    expect(constant.warpMarkers).toHaveLength(3);
    expect(constant.warpMarkers[2].beatTime - constant.warpMarkers[1].beatTime).toBeCloseTo(0.03125, 6);

    // Variable beatgrid (12 beats at ~128 BPM with slight drift)
    const beats = Array.from({ length: 16 }, (_, i) => 0.1 + i * (60 / 128) + (i > 8 ? 0.015 : 0));
    const gridded = buildWarpMap(10, 128, beats);
    expect(gridded.warpMarkers.length).toBeGreaterThanOrEqual(4);
    for (let i = 1; i < gridded.warpMarkers.length; i++) {
      expect(gridded.warpMarkers[i].secTime).toBeGreaterThan(gridded.warpMarkers[i - 1].secTime);
      expect(gridded.warpMarkers[i].beatTime).toBeGreaterThan(gridded.warpMarkers[i - 1].beatTime);
    }
  });

  it("generates Live 12 XML with MainTrack, Locators, Arrangement clips, Session scenes, and ClipSlot parity", () => {
    const sections = [
      { startSec: 0, endSec: 16, label: "A - intro & open", keyLabel: "Dm", colorIndex: 4 },
      { startSec: 16, endSec: 48, label: "B - chorus", keyLabel: "Dm", colorIndex: 12 },
      { startSec: 48, endSec: 64, label: "C - outro", keyLabel: "F", colorIndex: 22 },
    ];
    const xml = buildAbletonAlsXml({
      bpm: 120,
      durationSec: 64,
      sections,
      tracks: [
        {
          name: "Full Mix",
          relativePath: "Samples/Imported/Demo.wav",
          absolutePath: "C:/Music/Demo Project/Samples/Imported/Demo.wav",
          frames: 64 * 44100,
          sampleRate: 44100,
          warpMode: 4,
          colorIndex: 10,
        },
        {
          name: "Drums",
          relativePath: "Samples/Imported/Demo - drums.wav",
          absolutePath: "C:/Music/Demo Project/Samples/Imported/Demo - drums.wav",
          frames: 64 * 44100,
          sampleRate: 44100,
          warpMode: 0,
          colorIndex: 2,
          isDrums: true,
        },
      ],
      layout: "both",
      liveVersion: "live12",
    });

    expect(xml).toContain('MinorVersion="12.0_12117"');
    expect(xml).toContain("<MainTrack>");
    expect(xml).toContain('Value="AudioOut/Main"');
    expect(xml).not.toContain("<MasterTrack>");
    expect(xml).toContain('<Tempo><LomId Value="0" /><Manual Value="120" /></Tempo>');

    // XML escaping + key in names (omitted on Drums track)
    expect(xml).toContain('<Name Value="A - intro &amp; open - Dm" />');
    expect(xml).toContain('<Name Value="A - intro &amp; open" />');

    // 3 Locators
    expect(xml.match(/<Locator Id="/g)).toHaveLength(3);

    // At least 8 Scenes, and every ClipSlotList (MainSequencer + FreezeSequencer across 2 tracks = 4 lists) matches scene count
    const sceneCount = (xml.match(/<Scene Id="/g) ?? []).length;
    expect(sceneCount).toBe(8);
    const slotLists = xml.match(/<ClipSlotList>[\s\S]*?<\/ClipSlotList>/g) ?? [];
    expect(slotLists).toHaveLength(4);
    for (const list of slotLists) {
      expect(list.match(/<ClipSlot Id="/g)).toHaveLength(sceneCount);
    }

    // 2 tracks * (3 arrangement clips + 3 session clips) = 12 AudioClips
    expect(xml.match(/<AudioClip Id="/g)).toHaveLength(12);
    expect(xml).toContain('<RelativePathType Value="1" />');
    expect(xml).toContain('<RelativePath Value="Samples/Imported/Demo - drums.wav" />');
  });

  it("generates Live 11+ compatible XML using MasterTrack and supports arrangement-only and session-only layouts", () => {
    const baseSections = Array.from({ length: 10 }, (_, i) => ({
      startSec: i * 8,
      endSec: (i + 1) * 8,
      label: `S${i + 1}`,
      colorIndex: i,
    }));
    const track = {
      name: "Mix",
      relativePath: "Samples/Imported/Mix.wav",
      absolutePath: "/tmp/Mix.wav",
      frames: 80 * 44100,
      sampleRate: 44100,
      warpMode: 4 as const,
      colorIndex: 1,
    };

    const arrOnly = buildAbletonAlsXml({
      bpm: 128,
      durationSec: 80,
      sections: baseSections,
      tracks: [track],
      layout: "arrangement",
      liveVersion: "live11",
    });
    expect(arrOnly).toContain('MinorVersion="11.0_11300"');
    expect(arrOnly).toContain("<MasterTrack>");
    expect(arrOnly).toContain('Value="AudioOut/Master"');
    expect(arrOnly.match(/<Locator Id="/g)).toHaveLength(10);
    expect(arrOnly.match(/<Scene Id="/g)).toHaveLength(10);
    expect(arrOnly.match(/<AudioClip Id="/g)).toHaveLength(10); // arrangement only

    const sessOnly = buildAbletonAlsXml({
      bpm: 128,
      durationSec: 80,
      sections: baseSections,
      tracks: [track],
      layout: "session",
      liveVersion: "live11",
    });
    expect(sessOnly.match(/<Locator Id="/g)).toBeNull();
    expect(sessOnly.match(/<AudioClip Id="/g)).toHaveLength(10); // session only
  });

  it("exports a complete gzipped Ableton Live Project directory with Mix + 4 Stems", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "song-sections-als-"));
    try {
      const wavBuf = makeMinimalWav(44100 * 4, 44100);
      const mixPath = join(tmp, "mix.wav");
      const stemsDir = join(tmp, "stems");
      const outParent = join(tmp, "out");
      await writeFile(mixPath, wavBuf);
      const { mkdir } = await import("node:fs/promises");
      await mkdir(stemsDir, { recursive: true });
      await mkdir(outParent, { recursive: true });
      for (const stem of ["drums", "bass", "vocals", "other"]) {
        await writeFile(join(stemsDir, `${stem}.wav`), wavBuf);
      }

      const probed = await probeAudioFrames(mixPath, 4);
      expect(probed).toEqual({ frames: 44100 * 4, sampleRate: 44100 });

      const ctx: ExportContext = {
        trackName: "Club Track: Demo",
        audioFileName: "Club Track Demo.wav",
        audioFilePath: mixPath,
        mixPath,
        stemsDir,
        durationSec: 4,
        mode: "structure",
        bpm: 125,
        beats: [0, 0.48, 0.96, 1.44, 1.92, 2.4, 2.88, 3.36],
        downbeats: [0, 1.92],
        harmony: null,
      };

      const res = await exportAbletonLiveProject(
        ctx,
        {
          sections: [
            { start: 0, end: 2, label: "A - intro", color: 0x5480e4 },
            { start: 2, end: 4, label: "B - drop", color: 0xf66c03 },
          ],
          layout: "both",
          includeMix: true,
          includeStems: true,
          liveVersion: "live12",
          keyInNames: false,
        },
        outParent,
      );

      expect(res.trackCount).toBe(5);
      expect(res.locatorCount).toBe(2);
      expect(res.sceneCount).toBe(2);
      expect(res.sampleFiles).toHaveLength(5);
      expect(existsSync(join(res.projectDir, "Ableton Project Info"))).toBe(true);
      expect(existsSync(res.alsPath)).toBe(true);
      for (const f of res.sampleFiles) {
        expect(existsSync(f)).toBe(true);
      }

      const gz = await readFile(res.alsPath);
      expect(gz[0]).toBe(0x1f);
      expect(gz[1]).toBe(0x8b);
      const xml = gunzipSync(gz).toString("utf8");
      expect(xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
      expect(xml).toContain('<EffectiveName Value="Drums" />');
      expect(xml).toContain('<EffectiveName Value="Bass" />');
      expect(xml).toContain('<EffectiveName Value="Vocals" />');
      expect(xml).toContain('<EffectiveName Value="Other" />');
      expect(xml).toContain('<DefaultDuration Value="176400" />');
      expect(xml).toContain('<DefaultSampleRate Value="44100" />');
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
