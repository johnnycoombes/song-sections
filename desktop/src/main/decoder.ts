import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import { readPcmFile } from "../../../src/audio/pcmFile.js";
import { abortError, throwIfAborted } from "../../../src/core/abort.js";

export const SUPPORTED_AUDIO_EXTENSIONS = [
  "wav",
  "aif",
  "aiff",
  "aifc",
  "mp3",
  "flac",
  "ogg",
  "opus",
  "m4a",
  "aac",
  "wma",
  "webm",
  "mp4",
] as const;

export interface DecodedAudioFile {
  /** Path to a PCM WAV or AIFF file readable by readPcmFile and decodeForDemucs. */
  pcmPath: string;
  /** True when pcmPath is a temporary transcoded file that should be deleted when the session closes. */
  temporary: boolean;
}

/**
 * Checks whether `filePath` is already an uncompressed PCM WAV/AIFF readable directly by readPcmFile.
 * Reads only the header (no chunks processed).
 */
export async function isNativePcmFile(filePath: string): Promise<boolean> {
  const ext = extname(filePath).toLowerCase();
  if (![".wav", ".aif", ".aiff", ".aifc"].includes(ext)) return false;
  try {
    let ok = false;
    await readPcmFile(
      filePath,
      () => {
        throw new Error("__PROBE_DONE__");
      },
      {
        chunkFrames: 64,
        onHeader: (info) => {
          ok = info.sampleRate > 0 && info.channels > 0 && info.frames > 0;
        },
      },
    );
    return ok;
  } catch (err) {
    if (err instanceof Error && err.message === "__PROBE_DONE__") return true;
    return false;
  }
}

/** Finds a usable FFmpeg executable: bundled resources/bin -> ffmpeg-static package -> PATH. */
export function resolveFfmpegBinary(resourcesRoot: string): string | null {
  const exe = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  const bundled = join(resourcesRoot, "bin", exe);
  if (existsSync(bundled)) return bundled;

  // Dev checkout: look up ffmpeg-static if installed.
  try {
    const req = createRequire(join(resourcesRoot, "package.json"));
    const staticPath = req("ffmpeg-static") as string | null;
    if (staticPath && existsSync(staticPath)) return staticPath;
  } catch {
    // Try desktop/package.json as well when resourcesRoot is the repo root in dev.
    try {
      const req = createRequire(join(resourcesRoot, "desktop", "package.json"));
      const staticPath = req("ffmpeg-static") as string | null;
      if (staticPath && existsSync(staticPath)) return staticPath;
    } catch {
      // Not installed
    }
  }

  return "ffmpeg";
}

/** Transcodes any FFmpeg-supported audio file to a temporary 16-bit PCM WAV file. */
export function transcodeWithFfmpeg(
  ffmpegBin: string,
  inputPath: string,
  outputPath: string,
  signal?: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError("Decoding cancelled"));
    const args = ["-hide_banner", "-loglevel", "error", "-y", "-i", inputPath, "-vn", "-c:a", "pcm_s16le", "-f", "wav", outputPath];
    const child = spawn(ffmpegBin, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });

    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4000) stderr += chunk.toString("utf8");
    });

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(abortError("Decoding cancelled"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => signal?.removeEventListener("abort", onAbort);

    child.once("error", (err) => {
      cleanup();
      reject(err);
    });

    child.once("close", (code) => {
      cleanup();
      if (signal?.aborted) return reject(abortError("Decoding cancelled"));
      if (code === 0) return resolve();
      const detail = stderr.trim();
      reject(new Error(detail ? `Audio decode failed: ${detail}` : `Audio decode failed (ffmpeg exit ${code})`));
    });
  });
}

export type FallbackWebAudioDecoder = (inputPath: string, outputPath: string, signal?: AbortSignal) => Promise<void>;

/**
 * Ensures `inputPath` is available as an uncompressed PCM WAV/AIFF for Song Sections' DSP & Structure engines.
 * WAV/AIFF files pass through directly with zero overhead; MP3, FLAC, OGG, M4A/AAC, etc. are decoded cleanly.
 */
export async function ensurePcmAudio(opts: {
  inputPath: string;
  tempDir: string;
  resourcesRoot: string;
  signal?: AbortSignal;
  fallbackDecoder?: FallbackWebAudioDecoder;
}): Promise<DecodedAudioFile> {
  const { inputPath, tempDir, resourcesRoot, signal, fallbackDecoder } = opts;
  throwIfAborted(signal);
  if (await isNativePcmFile(inputPath)) {
    return { pcmPath: inputPath, temporary: false };
  }

  await mkdir(tempDir, { recursive: true });
  const outPath = join(tempDir, `decoded-${randomUUID()}.wav`);
  const ffmpegBin = resolveFfmpegBinary(resourcesRoot);

  try {
    if (ffmpegBin) {
      try {
        await transcodeWithFfmpeg(ffmpegBin, inputPath, outPath, signal);
        throwIfAborted(signal);
        return { pcmPath: outPath, temporary: true };
      } catch (err) {
        if (signal?.aborted) throw err;
        // If ffmpeg executable was missing (ENOENT) and a Web Audio fallback exists, try it.
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" && fallbackDecoder) {
          await fallbackDecoder(inputPath, outPath, signal);
          throwIfAborted(signal);
          return { pcmPath: outPath, temporary: true };
        }
        throw err;
      }
    }
    if (fallbackDecoder) {
      await fallbackDecoder(inputPath, outPath, signal);
      throwIfAborted(signal);
      return { pcmPath: outPath, temporary: true };
    }
    throw new Error("Could not decode this audio format because FFmpeg was not found.");
  } catch (err) {
    await rm(outPath, { force: true }).catch(() => undefined);
    throw err;
  }
}
