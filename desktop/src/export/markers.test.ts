import { describe, expect, it } from "vitest";
import {
  formatAudacityLabels,
  formatCsvMarkers,
  formatCueSheet,
  formatCueTime,
  formatJsonMarkers,
  formatReaperRegions,
  formatTimeMs,
  type MarkerExportInput,
} from "./markers.js";

const SAMPLE_INPUT: MarkerExportInput = {
  trackName: "Demo Song",
  audioFileName: "Demo Song.wav",
  durationSec: 120,
  mode: "structure",
  bpm: 128,
  beats: [0, 0.46875, 0.9375],
  downbeats: [0, 1.875],
  sections: [
    { start: 0, end: 30, label: "A - intro", color: 0x5c9ce6 },
    { start: 30, end: 75.5, label: 'B - chorus, "loud"', color: 0xffb901 },
    { start: 75.5, end: 120, label: "C - outro", color: 0x6cc686 },
  ],
  keyInNames: false,
};

describe("marker exporters", () => {
  it("formats MM:SS.mmm and CUE MM:SS:FF timestamps accurately", () => {
    expect(formatTimeMs(0)).toBe("00:00.000");
    expect(formatTimeMs(75.5)).toBe("01:15.500");
    expect(formatCueTime(0)).toBe("00:00:00");
    expect(formatCueTime(61.5)).toBe("01:01:38"); // 0.5 * 75 = 37.5 -> 38
  });

  it("produces RFC-4180 escaped CSV with CRLF line endings", () => {
    const csv = formatCsvMarkers(SAMPLE_INPUT);
    const lines = csv.trim().split("\r\n");
    expect(lines[0]).toBe("Index,Label,Start (s),End (s),Duration (s),Start,End,Key,Color");
    expect(lines[1]).toBe("1,A - intro,0.000,30.000,30.000,00:00.000,00:30.000,,#5C9CE6");
    expect(lines[2]).toContain('"B - chorus, ""loud"""');
    expect(lines[2]).toContain("#FFB901");
  });

  it("produces structured JSON including BPM, beats, and sections", () => {
    const parsed = JSON.parse(formatJsonMarkers(SAMPLE_INPUT));
    expect(parsed.trackName).toBe("Demo Song");
    expect(parsed.bpm).toBe(128);
    expect(parsed.sections).toHaveLength(3);
    expect(parsed.sections[1].color).toBe("#FFB901");
    expect(parsed.beats).toEqual([0, 0.4688, 0.9375]);
  });

  it("produces Audacity tab-separated region labels", () => {
    const txt = formatAudacityLabels(SAMPLE_INPUT);
    const lines = txt.trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe("0.000000\t30.000000\tA - intro");
    expect(lines[2]).toBe("75.500000\t120.000000\tC - outro");
  });

  it("produces REAPER Region Manager CSV", () => {
    const csv = formatReaperRegions(SAMPLE_INPUT);
    const lines = csv.trim().split("\r\n");
    expect(lines[0]).toBe("#,Name,Start,End,Length,Color");
    expect(lines[1]).toBe("R1,A - intro,00:00.000,00:30.000,00:30.000,#5C9CE6");
  });

  it("produces valid CUE sheet referencing audio file", () => {
    const cue = formatCueSheet(SAMPLE_INPUT);
    expect(cue).toContain('TITLE "Demo Song"');
    expect(cue).toContain('FILE "Demo Song.wav" WAVE');
    expect(cue).toContain("TRACK 01 AUDIO");
    expect(cue).toContain("INDEX 01 00:00:00");
    expect(cue).toContain("TRACK 02 AUDIO");
    expect(cue).toContain("INDEX 01 00:30:00");
  });
});
