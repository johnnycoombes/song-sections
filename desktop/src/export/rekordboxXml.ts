import { extname } from "node:path";
import { VERSION } from "../../../src/core/about.js";
import type { Section } from "../../../src/core/types.js";
import type { Harmony } from "../../../src/dialog/protocol.js";
import { clipKey, sectionKeys } from "../../../src/key/key.js";
import { sureKeyShort } from "./naming.js";

export type RekordboxCueMode = "both" | "memory" | "hot";

export interface RekordboxXmlInput {
  trackName: string;
  /** Full path to the source audio file on disk (encoded as file://localhost/... URI). */
  audioFilePath: string;
  durationSec: number;
  sections: Section[];
  bpm?: number | null;
  beats?: number[];
  downbeats?: number[];
  harmony?: Harmony | null;
  keyInNames?: boolean;
  fileSizeBytes?: number | null;
  sampleRate?: number | null;
  cueMode?: RekordboxCueMode;
  playlistName?: string;
}

const MAX_HOT_CUES = 8; // Hot Cues A..H (Num="0".."7")

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Encodes a Windows or POSIX file path into Rekordbox XML's `file://localhost/...` URI format,
 * matching `pyrekordbox.rbxml.encode_path`:
 *   `C:\Music\Demo Track 1.mp3` -> `file://localhost/C:/Music/Demo%20Track%201.mp3`
 */
export function encodeRekordboxLocation(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const encoded = normalized
    .split("/")
    .map((segment, index) => {
      // Keep Windows drive colon unencoded (e.g. "C:")
      if (index === 0 && /^[a-zA-Z]:$/.test(segment)) return segment;
      return encodeURIComponent(segment);
    })
    .join("/");
  return `file://localhost/${encoded}`;
}

export function inferRekordboxKind(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  switch (ext) {
    case ".wav":
      return "WAV File";
    case ".aif":
    case ".aiff":
    case ".aifc":
      return "AIFF File";
    case ".mp3":
      return "MP3 File";
    case ".flac":
      return "FLAC File";
    case ".m4a":
    case ".aac":
    case ".mp4":
      return "M4A File";
    case ".ogg":
    case ".opus":
      return "OGG File";
    default:
      return "Audio File";
  }
}

function rgbComponents(color: number): { r: number; g: number; b: number } {
  return {
    r: (color >> 16) & 0xff,
    g: (color >> 8) & 0xff,
    b: color & 0xff,
  };
}

/**
 * Formats Song Sections analysis as a Rekordbox 5/6/7 compatible XML library (`DJ_PLAYLISTS`).
 * Exports Track metadata, detected musical key (`Tonality`), beat grid (`TEMPO`),
 * Memory Cues (`Num="-1"`), colored Hot Cues A–H (`Num="0".."7"`), and a playlist node.
 */
export function formatRekordboxXml(input: RekordboxXmlInput): string {
  const cueMode: RekordboxCueMode = input.cueMode ?? "both";
  const includeKey = input.keyInNames !== false;
  const keys = input.harmony ? sectionKeys(input.harmony, input.sections).map(sureKeyShort) : input.sections.map(() => null);
  const overallKey = input.harmony ? sureKeyShort(clipKey(input.harmony)) : null;

  const trackAttrs: string[] = [
    `TrackID="1"`,
    `Name="${xmlEscape(input.trackName)}"`,
    `Kind="${xmlEscape(inferRekordboxKind(input.audioFilePath))}"`,
  ];
  if (typeof input.fileSizeBytes === "number" && input.fileSizeBytes > 0) {
    trackAttrs.push(`Size="${Math.round(input.fileSizeBytes)}"`);
  }
  trackAttrs.push(`TotalTime="${Math.max(0, Math.round(input.durationSec))}"`);
  if (typeof input.bpm === "number" && Number.isFinite(input.bpm) && input.bpm > 0) {
    trackAttrs.push(`AverageBpm="${input.bpm.toFixed(2)}"`);
  }
  if (typeof input.sampleRate === "number" && input.sampleRate > 0) {
    trackAttrs.push(`SampleRate="${Math.round(input.sampleRate)}"`);
  }
  if (overallKey) {
    trackAttrs.push(`Tonality="${xmlEscape(overallKey)}"`);
  }
  trackAttrs.push(`Location="${xmlEscape(encodeRekordboxLocation(input.audioFilePath))}"`);

  const children: string[] = [];

  // Beat grid (TEMPO): anchor at first downbeat if available, else first beat or 0.
  if (typeof input.bpm === "number" && Number.isFinite(input.bpm) && input.bpm > 0) {
    const inizio = input.downbeats?.[0] ?? input.beats?.[0] ?? 0;
    children.push(
      `      <TEMPO Inizio="${Math.max(0, inizio).toFixed(3)}" Bpm="${input.bpm.toFixed(2)}" Metro="4/4" Battito="1"/>`,
    );
  }

  // Memory cues (all sections, Num="-1")
  if (cueMode === "both" || cueMode === "memory") {
    input.sections.forEach((sec, i) => {
      const label = includeKey && keys[i] ? `${sec.label} · ${keys[i]}` : sec.label;
      children.push(
        `      <POSITION_MARK Name="${xmlEscape(label)}" Type="0" Start="${Math.max(0, sec.start).toFixed(3)}" Num="-1"/>`,
      );
    });
  }

  // Hot cues A..H (first 8 sections, Num="0".."7", with RGB color)
  if (cueMode === "both" || cueMode === "hot") {
    const hotCount = Math.min(MAX_HOT_CUES, input.sections.length);
    for (let i = 0; i < hotCount; i++) {
      const sec = input.sections[i];
      const label = includeKey && keys[i] ? `${sec.label} · ${keys[i]}` : sec.label;
      const { r, g, b } = rgbComponents(sec.color);
      children.push(
        `      <POSITION_MARK Name="${xmlEscape(label)}" Type="0" Start="${Math.max(0, sec.start).toFixed(3)}" Num="${i}" Red="${r}" Green="${g}" Blue="${b}"/>`,
      );
    }
  }

  const playlistName = xmlEscape(input.playlistName ?? "Song Sections");
  const lines = [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<DJ_PLAYLISTS Version="1.0.0">`,
    `  <PRODUCT Name="Song Sections" Version="${xmlEscape(VERSION)}" Company="Surreal Machines"/>`,
    `  <COLLECTION Entries="1">`,
    `    <TRACK ${trackAttrs.join(" ")}>`,
    ...children,
    `    </TRACK>`,
    `  </COLLECTION>`,
    `  <PLAYLISTS>`,
    `    <NODE Type="0" Name="ROOT" Count="1">`,
    `      <NODE Name="${playlistName}" Type="1" KeyType="0" Entries="1">`,
    `        <TRACK Key="1"/>`,
    `      </NODE>`,
    `    </NODE>`,
    `  </PLAYLISTS>`,
    `</DJ_PLAYLISTS>`,
  ];
  return lines.join("\r\n") + "\r\n";
}
