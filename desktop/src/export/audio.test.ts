import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { wavHeader } from "../../../src/audio/slice.js";
import { readPcmFile } from "../../../src/audio/pcmFile.js";
import { ALL_MARKER_FORMATS } from "../shared/ipc.js";
import { exportBundle, exportSingleSlice, type ExportContext } from "./audio.js";

async function writeTestWav(path: string, durationSec: number, sampleRate = 44100): Promise<void> {
  const frames = Math.round(durationSec * sampleRate);
  const header = wavHeader(sampleRate, 2, 16, frames);
  const data = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 16000);
    data.writeInt16LE(s, i * 4);
    data.writeInt16LE(s, i * 4 + 2);
  }
  await writeFile(path, Buffer.concat([header, data]));
}

describe("audio and bundle exporter", () => {
  const temps: string[] = [];

  afterEach(async () => {
    while (temps.length > 0) {
      await rm(temps.pop()!, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("exports sample-accurate single slice and full stems + slices + markers bundle", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ss-export-test-"));
    temps.push(dir);

    const mixPath = join(dir, "mix.wav");
    await writeTestWav(mixPath, 4);

    const stemsDir = join(dir, "stems");
    const outParent = join(dir, "out");
    await writeTestWav(join(dir, "drums.wav"), 4);

    // Create full 4-stem folder
    const { mkdir } = await import("node:fs/promises");
    await mkdir(stemsDir, { recursive: true });
    for (const s of ["drums", "bass", "vocals", "other"]) {
      await writeTestWav(join(stemsDir, `${s}.wav`), 4);
    }

    const ctx: ExportContext = {
      trackName: "Test Track",
      audioFileName: "Test Track.wav",
      mixPath,
      durationSec: 4,
      mode: "structure",
      stemsDir,
      harmony: null,
      bpm: 120,
    };

    const sections = [
      { start: 0, end: 2, label: "A - intro", color: 0x5c9ce6 },
      { start: 2, end: 4, label: "B - verse", color: 0xffb901 },
    ];

    // Single slice export
    const singlePath = join(dir, "single.wav");
    await exportSingleSlice(ctx, "mix", sections[0], false, singlePath);
    let singleFrames = 0;
    await readPcmFile(singlePath, () => undefined, { onHeader: (h) => (singleFrames = h.frames) });
    expect(singleFrames).toBe(88200);

    // Full bundle export
    const bundle = await exportBundle(
      ctx,
      {
        sections,
        exportMixSlices: true,
        exportFullStems: true,
        exportStemSlices: true,
        markerFormats: ALL_MARKER_FORMATS,
        keyInNames: false,
      },
      outParent,
    );

    // 2 mix slices + 4 full stems + (4 stems * 2 slices) + 6 marker files = 20 files
    expect(bundle.files).toHaveLength(20);
    expect(existsSync(join(bundle.outputDir, "slices", "mix", "01 - A - intro.wav"))).toBe(true);
    expect(existsSync(join(bundle.outputDir, "stems", "Test Track - drums.wav"))).toBe(true);
    expect(existsSync(join(bundle.outputDir, "slices", "bass", "02 - B - verse.wav"))).toBe(true);
    expect(existsSync(join(bundle.outputDir, "markers", "Test Track.sections.csv"))).toBe(true);
    expect(existsSync(join(bundle.outputDir, "markers", "Test Track.audacity.txt"))).toBe(true);
    expect(existsSync(join(bundle.outputDir, "markers", "Test Track.reaper.csv"))).toBe(true);
    expect(existsSync(join(bundle.outputDir, "markers", "Test Track.cue"))).toBe(true);
    expect(existsSync(join(bundle.outputDir, "markers", "Test Track.rekordbox.xml"))).toBe(true);
  });
});
