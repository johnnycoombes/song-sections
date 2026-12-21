import { copyFile, mkdir, open, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { gzipSync } from "node:zlib";
import type { Section } from "../../../src/core/types.js";
import { LIVE_PALETTE } from "../../../src/grouping/palette.js";
import { sectionKeys } from "../../../src/key/key.js";
import { STEM_NAMES, type StemName } from "../../../src/structure/contract.js";
import type { ExportContext } from "./audio.js";
import { safeFileName, sureKeyShort } from "./naming.js";

export type AbletonLayout = "both" | "arrangement" | "session";
export type AbletonVersion = "live12" | "live11";

/** Ableton Live WarpMode codes: 0 = Beats, 1 = Tones, 4 = Complex, 6 = Complex Pro. */
export type AbletonWarpMode = 0 | 1 | 4 | 6;

export interface AbletonTrackSpec {
  name: string;
  /** Relative path from the `.als` directory using forward slashes (e.g. `Samples/Imported/Track.wav`). */
  relativePath: string;
  /** Absolute file path using forward slashes as a secondary hint. */
  absolutePath: string;
  frames: number;
  sampleRate: number;
  warpMode: AbletonWarpMode;
  colorIndex: number;
  isDrums?: boolean;
}

export interface AbletonSectionSpec {
  startSec: number;
  endSec: number;
  label: string;
  keyLabel?: string | null;
  colorIndex: number;
}

export interface AbletonAlsInput {
  bpm: number;
  durationSec: number;
  beats?: readonly number[];
  sections: readonly AbletonSectionSpec[];
  tracks: readonly AbletonTrackSpec[];
  layout: AbletonLayout;
  liveVersion: AbletonVersion;
}

export interface AbletonProjectExportResult {
  projectDir: string;
  alsPath: string;
  sampleFiles: string[];
  trackCount: number;
  locatorCount: number;
  sceneCount: number;
}

const FLAT_LIVE_PALETTE: readonly number[] = LIVE_PALETTE.flat();

/** Maps a 0xRRGGBB color to the nearest index (0..69) in Ableton Live's 70-color palette. */
export function rgbToLiveColorIndex(rgb: number): number {
  const exact = FLAT_LIVE_PALETTE.indexOf(rgb & 0xffffff);
  if (exact >= 0) return exact;
  const r = (rgb >> 16) & 0xff;
  const g = (rgb >> 8) & 0xff;
  const b = rgb & 0xff;
  let bestIdx = 0;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < FLAT_LIVE_PALETTE.length; i++) {
    const c = FLAT_LIVE_PALETTE[i];
    const dr = r - ((c >> 16) & 0xff);
    const dg = g - ((c >> 8) & 0xff);
    const db = b - (c & 0xff);
    const d = dr * dr + dg * dg + db * db;
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return bestIdx;
}

const STEM_COLORS: Record<StemName, number> = {
  drums: rgbToLiveColorIndex(0xf66c03),
  bass: rgbToLiveColorIndex(0x10a4ee),
  vocals: rgbToLiveColorIndex(0xff94a6),
  other: rgbToLiveColorIndex(0x3dc300),
};

const STEM_WARP_MODES: Record<StemName, AbletonWarpMode> = {
  drums: 0, // Beats
  bass: 4, // Complex
  vocals: 6, // Complex Pro
  other: 4, // Complex
};

const STEM_LABELS: Record<StemName, string> = {
  drums: "Drums",
  bass: "Bass",
  vocals: "Vocals",
  other: "Other",
};

function escXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function fmtNum(x: number): string {
  if (!Number.isFinite(x)) return "0";
  const r = Math.round(x * 1e6) / 1e6;
  return Object.is(r, -0) ? "0" : String(r);
}

function valTag(tag: string, value: string | number | boolean): string {
  const rendered = typeof value === "string" ? escXml(value) : typeof value === "number" ? fmtNum(value) : String(value);
  return `<${tag} Value="${rendered}" />`;
}

/** Fast header-only WAV frame/sample-rate reader (falls back cleanly to durationSec * 44100 if non-WAV). */
export async function probeAudioFrames(filePath: string, durationSec: number): Promise<{ frames: number; sampleRate: number }> {
  const fallbackRate = 44100;
  const fallbackFrames = Math.max(1, Math.round(Math.max(0.1, durationSec) * fallbackRate));
  try {
    const fh = await open(filePath, "r");
    try {
      const head = Buffer.alloc(4096);
      const { bytesRead } = await fh.read(head, 0, head.length, 0);
      if (bytesRead >= 44 && head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WAVE") {
        let off = 12;
        let sampleRate = 0;
        let blockAlign = 0;
        let dataBytes = 0;
        while (off + 8 <= bytesRead) {
          const id = head.toString("ascii", off, off + 4);
          const size = head.readUInt32LE(off + 4);
          const body = off + 8;
          if (id === "fmt " && body + 16 <= bytesRead) {
            sampleRate = head.readUInt32LE(body + 4);
            blockAlign = head.readUInt16LE(body + 12);
          } else if (id === "data") {
            dataBytes = size;
            break;
          }
          off = body + size + (size % 2);
        }
        if (sampleRate > 0 && blockAlign > 0 && dataBytes > 0) {
          return { frames: Math.max(1, Math.floor(dataBytes / blockAlign)), sampleRate };
        }
      }
    } finally {
      await fh.close();
    }
  } catch {
    // Use fallback below
  }
  return { frames: fallbackFrames, sampleRate: fallbackRate };
}

export interface WarpPoint {
  secTime: number;
  beatTime: number;
}

/**
 * Builds a strictly monotonic SecTime <-> BeatTime warp map from the detected beatgrid (or constant BPM),
 * plus a trailing 1/32-beat marker as written by Ableton Live to lock the final segment tempo.
 */
export function buildWarpMap(
  durationSec: number,
  bpm: number,
  beats?: readonly number[],
): {
  secToBeat: (sec: number) => number;
  warpMarkers: WarpPoint[];
  totalBeats: number;
} {
  const safeBpm = Number.isFinite(bpm) && bpm >= 20 && bpm <= 300 ? bpm : 120;
  const safeDur = Math.max(0.1, Number.isFinite(durationSec) ? durationSec : 1);
  const bps = safeBpm / 60;

  // Collect strictly increasing beat timestamps within [0, safeDur]
  const cleanBeats: number[] = [];
  if (beats && beats.length >= 2) {
    for (const t of beats) {
      if (!Number.isFinite(t) || t < 0 || t > safeDur) continue;
      if (cleanBeats.length === 0 || t > cleanBeats[cleanBeats.length - 1] + 0.05) {
        cleanBeats.push(t);
      }
    }
  }

  let controlPoints: WarpPoint[];
  if (cleanBeats.length >= 4) {
    // Anchor beat 0 at SecTime=0; assign subsequent beat numbers preserving lead-in offset cleanly
    const leadInBeats = cleanBeats[0] > 0.02 ? cleanBeats[0] * bps : 0;
    controlPoints = [{ secTime: 0, beatTime: 0 }];
    // Sample every 4th beat (bar boundaries) so the warp table stays compact and smooth
    for (let i = 0; i < cleanBeats.length; i++) {
      const isBarOrEdge = i === 0 || i === cleanBeats.length - 1 || i % 4 === 0;
      if (!isBarOrEdge) continue;
      const sec = cleanBeats[i];
      const beat = leadInBeats + i;
      const prev = controlPoints[controlPoints.length - 1];
      if (sec > prev.secTime + 1e-4 && beat > prev.beatTime + 1e-4) {
        controlPoints.push({ secTime: sec, beatTime: beat });
      }
    }
    const last = controlPoints[controlPoints.length - 1];
    if (safeDur > last.secTime + 1e-3) {
      const tailBeats = (safeDur - last.secTime) * bps;
      controlPoints.push({ secTime: safeDur, beatTime: last.beatTime + Math.max(0.01, tailBeats) });
    }
  } else {
    controlPoints = [
      { secTime: 0, beatTime: 0 },
      { secTime: safeDur, beatTime: safeDur * bps },
    ];
  }

  const totalBeats = controlPoints[controlPoints.length - 1].beatTime;
  const secToBeat = (sec: number): number => {
    const clamped = Math.max(0, Math.min(safeDur, sec));
    if (clamped <= controlPoints[0].secTime) return 0;
    for (let i = 1; i < controlPoints.length; i++) {
      const a = controlPoints[i - 1];
      const b = controlPoints[i];
      if (clamped <= b.secTime || i === controlPoints.length - 1) {
        const span = Math.max(1e-9, b.secTime - a.secTime);
        const frac = (clamped - a.secTime) / span;
        return a.beatTime + frac * (b.beatTime - a.beatTime);
      }
    }
    return totalBeats;
  };

  // Ableton Live appends a follower warp marker 1/32 beat past the final marker to preserve final playback rate
  const tailStepBeat = 0.03125;
  const tailStepSec = tailStepBeat / bps;
  const warpMarkers: WarpPoint[] = [
    ...controlPoints,
    { secTime: controlPoints[controlPoints.length - 1].secTime + tailStepSec, beatTime: totalBeats + tailStepBeat },
  ];

  return { secToBeat, warpMarkers, totalBeats };
}

function buildNameBlock(trackName: string): string {
  return `<Name>${valTag("EffectiveName", trackName)}${valTag("UserName", trackName)}${valTag("Annotation", "")}${valTag("MemorizedFirstClipName", "")}</Name>`;
}

function buildWarpMarkersXml(markers: readonly WarpPoint[]): string {
  return `<WarpMarkers>${markers
    .map((m, idx) => `<WarpMarker Id="${idx}" SecTime="${fmtNum(m.secTime)}" BeatTime="${fmtNum(m.beatTime)}" />`)
    .join("")}</WarpMarkers>`;
}

function buildAudioClipXml(opts: {
  id: number;
  time: number;
  currentStart: number;
  currentEnd: number;
  loopStart: number;
  loopEnd: number;
  loopOn: boolean;
  label: string;
  colorIndex: number;
  track: AbletonTrackSpec;
  warpMarkersXml: string;
}): string {
  const { id, time, currentStart, currentEnd, loopStart, loopEnd, loopOn, label, colorIndex, track, warpMarkersXml } = opts;
  return (
    `<AudioClip Id="${id}" Time="${fmtNum(time)}">` +
    valTag("LomId", 0) +
    valTag("LomIdView", 0) +
    valTag("CurrentStart", currentStart) +
    valTag("CurrentEnd", currentEnd) +
    `<Loop>` +
    valTag("LoopStart", loopStart) +
    valTag("LoopEnd", loopEnd) +
    valTag("StartRelative", 0) +
    valTag("LoopOn", loopOn) +
    valTag("OutMarker", loopEnd) +
    valTag("HiddenLoopStart", loopStart) +
    valTag("HiddenLoopEnd", loopEnd) +
    `</Loop>` +
    valTag("Name", label) +
    valTag("Annotation", "") +
    valTag("Color", colorIndex) +
    valTag("LaunchMode", 0) +
    valTag("LaunchQuantisation", 0) +
    `<TimeSignature><TimeSignatures><RemoteableTimeSignature Id="0">${valTag("Numerator", 4)}${valTag("Denominator", 4)}${valTag("Time", 0)}</RemoteableTimeSignature></TimeSignatures></TimeSignature>` +
    `<Envelopes><Envelopes /></Envelopes>` +
    valTag("Legato", false) +
    valTag("Ram", false) +
    `<GrooveSettings>${valTag("GrooveId", -1)}</GrooveSettings>` +
    valTag("Disabled", false) +
    valTag("VelocityAmount", 0) +
    valTag("IsWarped", true) +
    `<SampleRef>` +
    `<FileRef>` +
    valTag("RelativePathType", 1) +
    valTag("RelativePath", track.relativePath) +
    valTag("Path", track.absolutePath) +
    valTag("Type", 1) +
    valTag("LivePackName", "") +
    valTag("LivePackId", "") +
    valTag("OriginalFileSize", 0) +
    valTag("OriginalCrc", 0) +
    `</FileRef>` +
    valTag("LastModDate", 0) +
    valTag("DefaultDuration", track.frames) +
    valTag("DefaultSampleRate", track.sampleRate) +
    `</SampleRef>` +
    valTag("WarpMode", track.warpMode) +
    valTag("Sync", true) +
    valTag("HiQ", true) +
    valTag("Fade", false) +
    valTag("PitchCoarse", 0) +
    valTag("PitchFine", 0) +
    valTag("SampleVolume", 1) +
    warpMarkersXml +
    valTag("MarkersGenerated", false) +
    valTag("IsSongTempoLeader", false) +
    `</AudioClip>`
  );
}

/**
 * Generates an Ableton Live 11 / 12 `.als` XML document with:
 *  - Master tempo set to the detected BPM
 *  - Arrangement Locators at every Song Section boundary
 *  - Color-coded warped AudioClips in Arrangement View and/or Session View Scenes
 */
export function buildAbletonAlsXml(input: AbletonAlsInput): string {
  const bpm = Number.isFinite(input.bpm) && input.bpm >= 20 && input.bpm <= 300 ? Math.round(input.bpm * 100) / 100 : 120;
  const { secToBeat, warpMarkers, totalBeats } = buildWarpMap(input.durationSec, bpm, input.beats);
  const warpMarkersXml = buildWarpMarkersXml(warpMarkers);

  // Build normalized non-overlapping section spans in beats
  const normalizedSections: Array<{
    startBeat: number;
    endBeat: number;
    label: string;
    keyLabel: string | null;
    colorIndex: number;
  }> = [];

  for (const s of input.sections) {
    let startBeat = secToBeat(s.startSec);
    if (normalizedSections.length > 0) {
      const prevEnd = normalizedSections[normalizedSections.length - 1].endBeat;
      if (startBeat < prevEnd) startBeat = prevEnd;
    }
    const rawEnd = secToBeat(s.endSec);
    const endBeat = Math.max(startBeat + 0.25, rawEnd);
    normalizedSections.push({
      startBeat,
      endBeat,
      label: s.label,
      keyLabel: s.keyLabel ?? null,
      colorIndex: s.colorIndex,
    });
  }

  const includeArrangement = input.layout === "both" || input.layout === "arrangement";
  const includeSession = input.layout === "both" || input.layout === "session";
  const sceneCount = Math.max(8, normalizedSections.length);
  const isLive11 = input.liveVersion === "live11";
  const mainTrackTag = isLive11 ? "MasterTrack" : "MainTrack";
  const audioOutTarget = isLive11 ? "AudioOut/Master" : "AudioOut/Main";

  const emptySlotList = () =>
    `<ClipSlotList>${Array.from(
      { length: sceneCount },
      (_, i) => `<ClipSlot Id="${i}">${valTag("LomId", 0)}<ClipSlot><Value /></ClipSlot>${valTag("HasStop", true)}${valTag("NeedRefreeze", true)}</ClipSlot>`,
    ).join("")}</ClipSlotList>`;

  const tracksXml = input.tracks
    .map((track, trackIdx) => {
      const trackId = 20 + trackIdx;
      const clipLabelFor = (sec: (typeof normalizedSections)[number]) =>
        sec.keyLabel && !track.isDrums ? `${sec.label} - ${sec.keyLabel}` : sec.label;

      const arrangementEvents = includeArrangement
        ? normalizedSections
            .map((sec, idx) =>
              buildAudioClipXml({
                id: idx,
                time: sec.startBeat,
                currentStart: sec.startBeat,
                currentEnd: sec.endBeat,
                loopStart: sec.startBeat,
                loopEnd: sec.endBeat,
                loopOn: false,
                label: clipLabelFor(sec),
                colorIndex: sec.colorIndex,
                track,
                warpMarkersXml,
              }),
            )
            .join("")
        : "";

      const sessionSlots = `<ClipSlotList>${Array.from({ length: sceneCount }, (_, slotIdx) => {
        const sec = includeSession && slotIdx < normalizedSections.length ? normalizedSections[slotIdx] : null;
        const clipXml = sec
          ? buildAudioClipXml({
              id: 0,
              time: 0,
              currentStart: sec.startBeat,
              currentEnd: sec.endBeat,
              loopStart: sec.startBeat,
              loopEnd: sec.endBeat,
              loopOn: true,
              label: clipLabelFor(sec),
              colorIndex: sec.colorIndex,
              track,
              warpMarkersXml,
            })
          : "";
        return (
          `<ClipSlot Id="${slotIdx}">` +
          valTag("LomId", 0) +
          `<ClipSlot><Value>${clipXml}</Value></ClipSlot>` +
          valTag("HasStop", true) +
          valTag("NeedRefreeze", true) +
          `</ClipSlot>`
        );
      }).join("")}</ClipSlotList>`;

      return (
        `<AudioTrack Id="${trackId}">` +
        buildNameBlock(track.name) +
        valTag("Color", track.colorIndex) +
        valTag("TrackGroupId", -1) +
        `<DeviceChain>` +
        `<AudioOutputRouting>${valTag("Target", audioOutTarget)}${valTag("UpperDisplayString", isLive11 ? "Master" : "Main")}${valTag("LowerDisplayString", "")}</AudioOutputRouting>` +
        `<Mixer>` +
        `<Volume>${valTag("LomId", 0)}${valTag("Manual", 1)}</Volume>` +
        `<Pan>${valTag("LomId", 0)}${valTag("Manual", 0)}</Pan>` +
        `<Speaker>${valTag("LomId", 0)}${valTag("Manual", true)}</Speaker>` +
        `</Mixer>` +
        `<MainSequencer>` +
        sessionSlots +
        `<Sample><ArrangerAutomation><Events>${arrangementEvents}</Events></ArrangerAutomation></Sample>` +
        `</MainSequencer>` +
        `<FreezeSequencer>${emptySlotList()}<Sample><ArrangerAutomation><Events /></ArrangerAutomation></Sample></FreezeSequencer>` +
        `</DeviceChain>` +
        `</AudioTrack>`
      );
    })
    .join("");

  const scenesXml = `<Scenes>${Array.from({ length: sceneCount }, (_, i) => {
    const sec = includeSession && i < normalizedSections.length ? normalizedSections[i] : null;
    const sceneName = sec ? (sec.keyLabel ? `${sec.label} - ${sec.keyLabel}` : sec.label) : "";
    const sceneColor = sec ? sec.colorIndex : -1;
    return (
      `<Scene Id="${i}">` +
      valTag("Name", sceneName) +
      valTag("Annotation", "") +
      valTag("Color", sceneColor) +
      valTag("Tempo", bpm) +
      valTag("IsTempoEnabled", false) +
      valTag("TimeSignatureId", 201) +
      valTag("IsTimeSignatureEnabled", false) +
      valTag("LomId", 0) +
      `</Scene>`
    );
  }).join("")}</Scenes>`;

  const locatorsXml = includeArrangement
    ? normalizedSections
        .map((sec, i) => {
          const locName = sec.keyLabel ? `${sec.label} - ${sec.keyLabel}` : sec.label;
          return `<Locator Id="${i}">${valTag("LomId", 0)}${valTag("Time", sec.startBeat)}${valTag("Name", locName)}${valTag("Annotation", "")}${valTag("IsSongStart", false)}</Locator>`;
        })
        .join("")
    : "";

  const headerAttrs = isLive11
    ? `MajorVersion="5" MinorVersion="11.0_11300" SchemaChangeCount="3" Creator="Ableton Live 11.3.21" Revision=""`
    : `MajorVersion="5" MinorVersion="12.0_12117" SchemaChangeCount="10" Creator="Ableton Live 12.1" Revision=""`;

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<Ableton ${headerAttrs}>` +
    `<LiveSet>` +
    valTag("NextPointeeId", 100000) +
    valTag("OverwriteProtectionNumber", 3072) +
    `<Tracks>${tracksXml}</Tracks>` +
    `<${mainTrackTag}><DeviceChain><Mixer>` +
    `<Tempo>${valTag("LomId", 0)}${valTag("Manual", bpm)}</Tempo>` +
    `<TimeSignature>${valTag("LomId", 0)}${valTag("Manual", 201)}</TimeSignature>` +
    `</Mixer></DeviceChain></${mainTrackTag}>` +
    scenesXml +
    `<Transport>${valTag("LoopOn", false)}${valTag("LoopStart", 0)}${valTag("LoopLength", Math.max(4, totalBeats))}${valTag("LoopIsSongStart", false)}${valTag("CurrentTime", 0)}</Transport>` +
    `<Locators><Locators>${locatorsXml}</Locators></Locators>` +
    `</LiveSet>` +
    `</Ableton>\n`
  );
}

/**
 * Exports a self-contained Ableton Live Project folder:
 *   `<parentDir>/<Track Name> Project/`
 *     `Ableton Project Info/`
 *     `Samples/Imported/<audio files>`
 *     `<Track Name>.als` (gzip-compressed XML)
 */
export async function exportAbletonLiveProject(
  ctx: ExportContext,
  opts: {
    sections: readonly Section[];
    layout: AbletonLayout;
    includeMix: boolean;
    includeStems: boolean;
    liveVersion: AbletonVersion;
    keyInNames: boolean;
  },
  parentDir: string,
): Promise<AbletonProjectExportResult> {
  const safeTrack = safeFileName(ctx.trackName);
  const projectDir = join(parentDir, `${safeTrack} Project`);
  const infoDir = join(projectDir, "Ableton Project Info");
  const samplesDir = join(projectDir, "Samples", "Imported");
  await mkdir(infoDir, { recursive: true });
  await mkdir(samplesDir, { recursive: true });

  const sampleFiles: string[] = [];
  const tracks: AbletonTrackSpec[] = [];

  const wantStems = opts.includeStems && Boolean(ctx.stemsDir);
  const wantMix = opts.includeMix || !wantStems;

  if (wantMix) {
    const mixExt = extname(ctx.mixPath) || ".wav";
    const mixFileName = `${safeTrack}${mixExt}`;
    const mixDest = join(samplesDir, mixFileName);
    await copyFile(ctx.mixPath, mixDest);
    sampleFiles.push(mixDest);
    const info = await probeAudioFrames(mixDest, ctx.durationSec);
    tracks.push({
      name: ctx.trackName,
      relativePath: `Samples/Imported/${mixFileName}`,
      absolutePath: mixDest.replace(/\\/g, "/"),
      frames: info.frames,
      sampleRate: info.sampleRate,
      warpMode: 4, // Complex
      colorIndex: rgbToLiveColorIndex(0x5480e4),
    });
  }

  if (wantStems && ctx.stemsDir) {
    for (const stem of STEM_NAMES) {
      const src = join(ctx.stemsDir, `${stem}.wav`);
      const fileName = `${safeTrack} - ${stem}.wav`;
      const dest = join(samplesDir, fileName);
      await copyFile(src, dest);
      sampleFiles.push(dest);
      const info = await probeAudioFrames(dest, ctx.durationSec);
      tracks.push({
        name: STEM_LABELS[stem],
        relativePath: `Samples/Imported/${fileName}`,
        absolutePath: dest.replace(/\\/g, "/"),
        frames: info.frames,
        sampleRate: info.sampleRate,
        warpMode: STEM_WARP_MODES[stem],
        colorIndex: STEM_COLORS[stem],
        isDrums: stem === "drums",
      });
    }
  }

  const keys =
    opts.keyInNames && ctx.harmony ? sectionKeys(ctx.harmony, [...opts.sections]).map(sureKeyShort) : opts.sections.map(() => null);

  const sectionSpecs: AbletonSectionSpec[] = opts.sections.map((s, i) => ({
    startSec: s.start,
    endSec: s.end,
    label: s.label,
    keyLabel: keys[i],
    colorIndex: rgbToLiveColorIndex(s.color),
  }));

  const xml = buildAbletonAlsXml({
    bpm: ctx.bpm && ctx.bpm > 0 ? ctx.bpm : 120,
    durationSec: ctx.durationSec,
    beats: ctx.beats,
    sections: sectionSpecs,
    tracks,
    layout: opts.layout,
    liveVersion: opts.liveVersion,
  });

  const alsPath = join(projectDir, `${safeTrack}.als`);
  const gz = gzipSync(Buffer.from(xml, "utf8"));
  await writeFile(alsPath, gz);

  const includeArrangement = opts.layout === "both" || opts.layout === "arrangement";
  const includeSession = opts.layout === "both" || opts.layout === "session";

  return {
    projectDir,
    alsPath,
    sampleFiles,
    trackCount: tracks.length,
    locatorCount: includeArrangement ? sectionSpecs.length : 0,
    sceneCount: includeSession ? sectionSpecs.length : 0,
  };
}
