import type { Section } from "../../../src/core/types.js";
import type { DialogMode, Harmony } from "../../../src/dialog/protocol.js";
import { clipKey, keyLong, sectionKeys } from "../../../src/key/key.js";
import type { StemName } from "../../../src/structure/contract.js";
import type { MarkerFormat } from "../shared/ipc.js";
import { rgbHex, sureKeyShort } from "./naming.js";
import { formatRekordboxXml } from "./rekordboxXml.js";

export interface MarkerExportInput {
  trackName: string;
  audioFileName: string;
  /** Full path to the source audio file on disk (used for Rekordbox XML Location URI). */
  audioFilePath?: string;
  /** File size in bytes on disk (optional, used in Rekordbox XML Size attribute). */
  fileSizeBytes?: number | null;
  durationSec: number;
  mode: DialogMode;
  sections: Section[];
  bpm?: number | null;
  beats?: number[];
  downbeats?: number[];
  harmony?: Harmony | null;
  keyInNames?: boolean;
  stems?: Record<StemName, Section[]>;
}

export interface MarkerFormatMeta {
  format: MarkerFormat;
  label: string;
  extension: string;
  suffix: string;
  filterName: string;
}

export const MARKER_FORMAT_META: Record<MarkerFormat, MarkerFormatMeta> = {
  csv: { format: "csv", label: "CSV", extension: "csv", suffix: ".sections.csv", filterName: "CSV Spreadsheet" },
  json: { format: "json", label: "JSON", extension: "json", suffix: ".sections.json", filterName: "JSON Data" },
  audacity: { format: "audacity", label: "Audacity Labels", extension: "txt", suffix: ".audacity.txt", filterName: "Audacity Labels" },
  reaper: { format: "reaper", label: "REAPER Regions", extension: "csv", suffix: ".reaper.csv", filterName: "REAPER Region CSV" },
  cue: { format: "cue", label: "CUE Sheet", extension: "cue", suffix: ".cue", filterName: "CUE Sheet" },
  rekordbox: { format: "rekordbox", label: "Rekordbox 7 XML", extension: "xml", suffix: ".rekordbox.xml", filterName: "Rekordbox XML Library" },
};

function csvEscape(value: string): string {
  if (/[",\r\n]/.test(value)) return `"${value.replace(/"/g, '""')}"`;
  return value;
}

/** Formats seconds as MM:SS.mmm (e.g. 01:23.450). */
export function formatTimeMs(sec: number): string {
  const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const totalMs = Math.round(s * 1000);
  const mins = Math.floor(totalMs / 60_000);
  const remSec = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(mins).padStart(2, "0")}:${String(remSec).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

/** Formats seconds as CUE sheet MM:SS:FF (75 frames per second). */
export function formatCueTime(sec: number): string {
  const s = Math.max(0, Number.isFinite(sec) ? sec : 0);
  const totalFrames = Math.round(s * 75);
  const mins = Math.floor(totalFrames / (75 * 60));
  const secs = Math.floor((totalFrames % (75 * 60)) / 75);
  const frames = totalFrames % 75;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}:${String(frames).padStart(2, "0")}`;
}

function sectionKeyList(input: MarkerExportInput): (string | null)[] {
  if (!input.harmony) return input.sections.map(() => null);
  return sectionKeys(input.harmony, input.sections).map(sureKeyShort);
}

function displayLabel(label: string, key: string | null, keyInNames: boolean): string {
  return keyInNames && key ? `${label} · ${key}` : label;
}

/** Generic CSV with timestamps in seconds and MM:SS.mmm, duration, musical key, and hex color. */
export function formatCsvMarkers(input: MarkerExportInput): string {
  const keys = sectionKeyList(input);
  const rows = [
    ["Index", "Label", "Start (s)", "End (s)", "Duration (s)", "Start", "End", "Key", "Color"].join(","),
    ...input.sections.map((s, i) => {
      const dur = Math.max(0, s.end - s.start);
      return [
        String(i + 1),
        csvEscape(s.label),
        s.start.toFixed(3),
        s.end.toFixed(3),
        dur.toFixed(3),
        formatTimeMs(s.start),
        formatTimeMs(s.end),
        csvEscape(keys[i] ?? ""),
        rgbHex(s.color),
      ].join(",");
    }),
  ];
  return rows.join("\r\n") + "\r\n";
}

/** Full structured JSON including sections, musical keys, BPM, beats/downbeats, and stem pattern slices. */
export function formatJsonMarkers(input: MarkerExportInput): string {
  const keys = sectionKeyList(input);
  const overall = input.harmony ? clipKey(input.harmony) : null;
  const doc = {
    trackName: input.trackName,
    audioFile: input.audioFileName,
    durationSec: Number(input.durationSec.toFixed(4)),
    mode: input.mode,
    bpm: input.bpm ?? null,
    key: overall ? { label: keyLong(overall), short: sureKeyShort(overall), sure: overall.sure } : null,
    sections: input.sections.map((s, i) => ({
      index: i + 1,
      label: s.label,
      start: Number(s.start.toFixed(4)),
      end: Number(s.end.toFixed(4)),
      duration: Number(Math.max(0, s.end - s.start).toFixed(4)),
      key: keys[i],
      color: rgbHex(s.color),
    })),
    ...(input.beats && input.beats.length > 0 ? { beats: input.beats.map((t) => Number(t.toFixed(4))) } : {}),
    ...(input.downbeats && input.downbeats.length > 0 ? { downbeats: input.downbeats.map((t) => Number(t.toFixed(4))) } : {}),
    ...(input.stems
      ? {
          stems: Object.fromEntries(
            Object.entries(input.stems).map(([stem, slices]) => [
              stem,
              slices.map((s, i) => ({
                index: i + 1,
                label: s.label,
                start: Number(s.start.toFixed(4)),
                end: Number(s.end.toFixed(4)),
                duration: Number(Math.max(0, s.end - s.start).toFixed(4)),
                color: rgbHex(s.color),
              })),
            ]),
          ),
        }
      : {}),
  };
  return JSON.stringify(doc, null, 2) + "\n";
}

/** Audacity region label file: tab-separated `start\tend\tlabel`. */
export function formatAudacityLabels(input: MarkerExportInput): string {
  const keys = sectionKeyList(input);
  const includeKey = input.keyInNames !== false;
  return (
    input.sections
      .map((s, i) => {
        const label = displayLabel(s.label, keys[i], includeKey).replace(/[\t\r\n]+/g, " ");
        return `${s.start.toFixed(6)}\t${s.end.toFixed(6)}\t${label}`;
      })
      .join("\n") + "\n"
  );
}

/** REAPER Region/Marker Manager CSV (`#,Name,Start,End,Length,Color`). */
export function formatReaperRegions(input: MarkerExportInput): string {
  const keys = sectionKeyList(input);
  const includeKey = input.keyInNames !== false;
  const rows = [
    "#,Name,Start,End,Length,Color",
    ...input.sections.map((s, i) => {
      const dur = Math.max(0, s.end - s.start);
      const name = displayLabel(s.label, keys[i], includeKey);
      return [
        `R${i + 1}`,
        csvEscape(name),
        formatTimeMs(s.start),
        formatTimeMs(s.end),
        formatTimeMs(dur),
        rgbHex(s.color),
      ].join(",");
    }),
  ];
  return rows.join("\r\n") + "\r\n";
}

/** Standard CUE sheet referencing the source audio file. */
export function formatCueSheet(input: MarkerExportInput): string {
  const keys = sectionKeyList(input);
  const includeKey = input.keyInNames !== false;
  const q = (s: string) => s.replace(/"/g, "'");
  const lines = [
    `TITLE "${q(input.trackName)}"`,
    `FILE "${q(input.audioFileName)}" WAVE`,
  ];
  // CUE supports up to 99 tracks.
  const count = Math.min(99, input.sections.length);
  for (let i = 0; i < count; i++) {
    const s = input.sections[i];
    const title = displayLabel(s.label, keys[i], includeKey);
    lines.push(`  TRACK ${String(i + 1).padStart(2, "0")} AUDIO`);
    lines.push(`    TITLE "${q(title)}"`);
    lines.push(`    INDEX 01 ${formatCueTime(s.start)}`);
  }
  return lines.join("\r\n") + "\r\n";
}

/** Renders marker content in the requested format. */
export function formatMarkers(format: MarkerFormat, input: MarkerExportInput): string {
  switch (format) {
    case "csv":
      return formatCsvMarkers(input);
    case "json":
      return formatJsonMarkers(input);
    case "audacity":
      return formatAudacityLabels(input);
    case "reaper":
      return formatReaperRegions(input);
    case "cue":
      return formatCueSheet(input);
    case "rekordbox":
      return formatRekordboxXml({
        trackName: input.trackName,
        audioFilePath: input.audioFilePath ?? input.audioFileName,
        durationSec: input.durationSec,
        sections: input.sections,
        bpm: input.bpm,
        beats: input.beats,
        downbeats: input.downbeats,
        harmony: input.harmony,
        keyInNames: input.keyInNames,
        fileSizeBytes: input.fileSizeBytes,
      });
  }
}
