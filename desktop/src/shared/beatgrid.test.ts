import { describe, expect, it } from "vitest";
import {
  adjustGridBpm,
  beatGridToOverride,
  buildBarWarpGrid,
  buildConstantGrid,
  buildInitialBeatGrid,
  changeGridUnit,
  cycleBarPhase,
  formatTimecode,
  getBeatAtTime,
  getDownbeatTimes,
  moveWarpMarker,
  nudgeGridPhase,
  scaleGridTempo,
  setDownbeatAtTime,
  warpNearestDownbeatToTime,
} from "./beatgrid.js";

describe("Beatgrid Editor math (ported from beatgrid-studio)", () => {
  it("builds a constant grid with downbeat warp markers quantized to integer sample lattice", () => {
    const grid = buildConstantGrid({
      duration: 16,
      bpm: 120,
      phase: 0.1,
      beats_per_bar: 4,
      downbeat_offset: 0,
      unit: 44100,
    });

    expect(grid.mode).toBe("constant");
    expect(grid.bpm).toBe(120);
    expect(grid.beats.length).toBeGreaterThanOrEqual(32);
    expect(grid.warp_markers.length).toBeGreaterThanOrEqual(8);
    expect(grid.beats[0].bar).toBe(1);
    expect(grid.beats[0].time).toBeCloseTo(0.1, 4);
    for (const wm of grid.warp_markers) {
      expect(wm.bar).toBe(1);
      expect(grid.beats[wm.beat_index].is_warp_marker).toBe(true);
    }
  });

  it("builds a bar-warped grid measuring per-bar BPM from consecutive downbeats", () => {
    // Bar 1: 2.0s (120 BPM), Bar 2: 1.875s (128 BPM), Bar 3: 2.0s (120 BPM)
    const grid = buildBarWarpGrid({
      downbeatTimes: [0.0, 2.0, 3.875, 5.875],
      duration: 6,
      beats_per_bar: 4,
      unit: 44100,
    });

    expect(grid.mode).toBe("warp");
    expect(grid.warp_markers[0].bpm).toBeCloseTo(120, 1);
    expect(grid.warp_markers[1].bpm).toBeCloseTo(128, 1);
    expect(grid.warp_markers[2].bpm).toBeCloseTo(120, 1);
    expect(grid.beats[4].time).toBeCloseTo(2.0, 4);
    expect(grid.beats[8].time).toBeCloseTo(3.875, 4);
  });

  it("nudges phase, adjusts BPM, halves/doubles tempo, and warps individual bars cleanly", () => {
    const base = buildInitialBeatGrid({
      durationSec: 16,
      bpm: 120,
      downbeats: [0, 2, 4, 6, 8, 10, 12, 14],
    });
    expect(base.mode).toBe("warp");

    const nudged = nudgeGridPhase(base, 16, 25);
    expect(nudged.beats[0].time).toBeCloseTo(0.025, 3);

    const faster = adjustGridBpm(base, 16, 128, 0);
    expect(faster.bpm).toBeCloseTo(128, 1);

    const doubled = scaleGridTempo(base, 16, 2);
    expect(doubled.bpm).toBeCloseTo(240, 1);

    const halved = scaleGridTempo(doubled, 16, 0.5);
    expect(halved.bpm).toBeCloseTo(120, 1);

    const warped = moveWarpMarker(base, 16, 1, 2.2);
    expect(getDownbeatTimes(warped)[1]).toBeCloseTo(2.2, 3);
    expect(getDownbeatTimes(warped)[2]).toBeCloseTo(4.0, 3);

    const snapped = warpNearestDownbeatToTime(base, 16, 4.15);
    expect(getDownbeatTimes(snapped)[2]).toBeCloseTo(4.15, 3);
  });

  it("supports setDownbeatAtTime, cycleBarPhase, lattice unit switching, and BeatgridOverride export", () => {
    const base = buildConstantGrid({
      duration: 12,
      bpm: 120,
      phase: 0,
      beats_per_bar: 4,
      downbeat_offset: 0,
      unit: 44100,
    });

    const cycled = cycleBarPhase(base, 12, 1);
    expect(cycled.phase).toBeCloseTo(0.5, 4);

    const set1 = setDownbeatAtTime(base, 12, 1.0, true);
    expect(set1.phase).toBeCloseTo(1.0, 4);

    const unit11k = changeGridUnit(base, 12, 11025);
    expect(unit11k.unit).toBe(11025);

    const info = getBeatAtTime(base, 2.55);
    expect(info.barNumber).toBe(2);
    expect(info.beatInBar).toBe(2);
    expect(info.isDownbeat).toBe(false);

    const override = beatGridToOverride(base);
    expect(override.bpm).toBe(120);
    expect(override.beats.length).toBe(base.beats.length);
    expect(override.downbeats.length).toBe(base.warp_markers.length);
    expect(formatTimecode(65.234)).toBe("01:05.234");
  });
});
