import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { writeSlices, type SliceCut } from "../../../src/audio/slice.js";
import type { Section } from "../../../src/core/types.js";
import type { DialogMode, Harmony, SendSource } from "../../../src/dialog/protocol.js";
import { sectionKeys } from "../../../src/key/key.js";
import { STEM_NAMES, type StemName } from "../../../src/structure/contract.js";
import type { MarkerFormat } from "../shared/ipc.js";
import { formatMarkers, MARKER_FORMAT_META, type MarkerExportInput } from "./markers.js";
import { padIndex, safeFileName, sureKeyShort, uniqueFileNames } from "./naming.js";

export interface ExportContext {
  trackName: string;
  audioFileName: string;
  /** Full path to the original audio file on disk (used for Rekordbox XML Location & ANLZ lookup). */
  audioFilePath?: string;
  fileSizeBytes?: number | null;
  mixPath: string;
  durationSec: number;
  mode: DialogMode;
  stemsDir: string | null;
  harmony: Harmony | null;
  bpm: number | null;
  beats?: number[];
  downbeats?: number[];
}

function keysForSource(
  source: SendSource,
  sections: Section[],
  harmony: Harmony | null,
  keyInNames: boolean,
): (string | null)[] {
  if (!keyInNames || !harmony || source === "drums") return sections.map(() => null);
  return sectionKeys(harmony, sections).map(sureKeyShort);
}

/** Suggested default filename when exporting a single section/pattern slice. */
export function defaultSingleSliceName(
  trackName: string,
  source: SendSource,
  section: Section,
  key: string | null,
): string {
  const parts = [trackName, section.label];
  if (source !== "mix") parts.push(`(${source})`);
  if (key) parts.push(key);
  return `${safeFileName(parts.join(" - "))}.wav`;
}

/** Exports a single section or pattern slice to `destPath` as sample-accurate PCM WAV. */
export async function exportSingleSlice(
  ctx: ExportContext,
  source: SendSource,
  section: Section,
  isLast: boolean,
  destPath: string,
): Promise<void> {
  const srcPath = source === "mix" ? ctx.mixPath : ctx.stemsDir ? join(ctx.stemsDir, `${source}.wav`) : null;
  if (!srcPath) throw new Error(`Stem "${source}" is not available for export.`);
  const toEnd = isLast && Math.abs(section.end - ctx.durationSec) < 0.05;
  await writeSlices(srcPath, [{ startSec: section.start, endSec: section.end, toEnd, path: destPath }]);
}

/** Exports all sections/slices of a given source (`mix` or a stem) into `destDir`. */
export async function exportSourceSlices(
  ctx: ExportContext,
  source: SendSource,
  sections: Section[],
  keyInNames: boolean,
  destDir: string,
): Promise<string[]> {
  if (sections.length === 0) return [];
  const srcPath = source === "mix" ? ctx.mixPath : ctx.stemsDir ? join(ctx.stemsDir, `${source}.wav`) : null;
  if (!srcPath) throw new Error(`Stem "${source}" is not available for export.`);
  await mkdir(destDir, { recursive: true });
  const keys = keysForSource(source, sections, ctx.harmony, keyInNames);
  const bases = sections.map((s, i) => {
    const num = padIndex(i, sections.length);
    const keyTag = keys[i] ? ` - ${keys[i]}` : "";
    return `${num} - ${s.label}${keyTag}`;
  });
  const names = uniqueFileNames(bases, ".wav");
  const cuts: SliceCut[] = sections.map((s, i) => ({
    startSec: s.start,
    endSec: s.end,
    toEnd: i === sections.length - 1 && Math.abs(s.end - ctx.durationSec) < 0.05,
    path: join(destDir, names[i]),
  }));
  await writeSlices(srcPath, cuts);
  return cuts.map((c) => c.path);
}

/** Exports one full stem WAV (or mix WAV) to `destPath`. */
export async function exportFullSource(ctx: ExportContext, source: SendSource, destPath: string): Promise<void> {
  const srcPath = source === "mix" ? ctx.mixPath : ctx.stemsDir ? join(ctx.stemsDir, `${source}.wav`) : null;
  if (!srcPath) throw new Error(`Stem "${source}" is not available for export.`);
  await copyFile(srcPath, destPath);
}

/** Copies all four full separated stems into `destDir`. */
export async function exportAllFullStems(ctx: ExportContext, destDir: string): Promise<string[]> {
  if (!ctx.stemsDir) throw new Error("Separated stems are not available. Run Structure analysis first.");
  await mkdir(destDir, { recursive: true });
  const written: string[] = [];
  const prefix = safeFileName(ctx.trackName);
  for (const stem of STEM_NAMES) {
    const dest = join(destDir, `${prefix} - ${stem}.wav`);
    await copyFile(join(ctx.stemsDir, `${stem}.wav`), dest);
    written.push(dest);
  }
  return written;
}

/** Writes one or more marker formats into `destDir`. */
export async function exportMarkerFiles(
  input: MarkerExportInput,
  formats: readonly MarkerFormat[],
  destDir: string,
): Promise<string[]> {
  if (formats.length === 0) return [];
  await mkdir(destDir, { recursive: true });
  const base = safeFileName(input.trackName);
  const written: string[] = [];
  for (const format of formats) {
    const meta = MARKER_FORMAT_META[format];
    const dest = join(destDir, `${base}${meta.suffix}`);
    await writeFile(dest, formatMarkers(format, input), "utf8");
    written.push(dest);
  }
  return written;
}

/** Writes a single marker file directly to `destPath`. */
export async function exportSingleMarkerFile(
  input: MarkerExportInput,
  format: MarkerFormat,
  destPath: string,
): Promise<void> {
  await writeFile(destPath, formatMarkers(format, input), "utf8");
}

export interface BundleExportRequest {
  sections: Section[];
  pieces?: Section[];
  sliceBy?: "sections" | StemName;
  stems?: Record<StemName, Section[]>;
  exportMixSlices: boolean;
  exportFullStems: boolean;
  exportStemSlices: boolean;
  markerFormats: readonly MarkerFormat[];
  keyInNames: boolean;
}

/**
 * Exports a complete organized folder bundle (`<parentDir>/<trackName> - Song Sections/`):
 * - `slices/<source>/` for mix section slices and/or per-stem pattern slices
 * - `stems/` for full 44.1 kHz stereo stems (drums, bass, vocals, other)
 * - `markers/` for CSV, JSON, Audacity, REAPER, and CUE marker files
 */
export async function exportBundle(
  ctx: ExportContext,
  req: BundleExportRequest,
  parentDir: string,
): Promise<{ outputDir: string; files: string[] }> {
  const outputDir = join(parentDir, `${safeFileName(ctx.trackName)} - Song Sections`);
  await mkdir(outputDir, { recursive: true });
  const files: string[] = [];

  if (req.exportMixSlices) {
    const targetSections = req.sliceBy && req.sliceBy !== "sections" && req.pieces ? req.pieces : req.sections;
    const sub = req.sliceBy && req.sliceBy !== "sections" ? join("slices", `mix-by-${req.sliceBy}`) : join("slices", "mix");
    const out = await exportSourceSlices(ctx, "mix", targetSections, req.keyInNames, join(outputDir, sub));
    files.push(...out);
  }

  if (req.exportFullStems && ctx.stemsDir) {
    const out = await exportAllFullStems(ctx, join(outputDir, "stems"));
    files.push(...out);
  }

  if (req.exportStemSlices && ctx.stemsDir) {
    for (const stem of STEM_NAMES) {
      const slices = req.stems?.[stem] ?? req.sections;
      if (slices.length === 0) continue;
      const out = await exportSourceSlices(ctx, stem, slices, req.keyInNames, join(outputDir, "slices", stem));
      files.push(...out);
    }
  }

  if (req.markerFormats.length > 0) {
    const markerInput: MarkerExportInput = {
      trackName: ctx.trackName,
      audioFileName: basename(ctx.audioFileName),
      audioFilePath: ctx.audioFilePath,
      fileSizeBytes: ctx.fileSizeBytes,
      durationSec: ctx.durationSec,
      mode: ctx.mode,
      sections: req.sections,
      bpm: ctx.bpm,
      beats: ctx.beats,
      downbeats: ctx.downbeats,
      harmony: ctx.harmony,
      keyInNames: req.keyInNames,
      stems: req.stems,
    };
    const out = await exportMarkerFiles(markerInput, req.markerFormats, join(outputDir, "markers"));
    files.push(...out);
  }

  return { outputDir, files };
}
