import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { loadCached, saveCached } from "../../../src/analysis/cache.js";
import { analyseCue, DEFAULT_GRANULARITY, type CueAnalysis } from "../../../src/analysis/cue.js";
import { prepareAudio, type PreparedAudio } from "../../../src/audio/prepare.js";
import { throwIfAborted } from "../../../src/core/abort.js";
import { settledOrAborted, startBackground, type BackgroundRun, type BackgroundState } from "../../../src/core/background.js";
import { backgroundPace, type BackgroundPace, type HostActivity } from "../../../src/core/pace.js";
import { sharedFile, type SharedFile } from "../../../src/core/sharedFile.js";
import {
  DEFAULT_STRUCTURE_PREFS,
  type DialogMode,
  type DialogPayload,
  type Harmony,
  type ModeInfo,
  type StructurePrefs,
  type StructureProgress,
} from "../../../src/dialog/protocol.js";
import { cachedHarmony, mixHarmony, stemsHarmony } from "../../../src/key/harmony.js";
import type { PatternFeatures } from "../../../src/patterns/contract.js";
import { cachedPatterns, computePatterns } from "../../../src/patterns/host.js";
import { loadSettings, saveSettings } from "../../../src/settings.js";
import { auditionDir, auditionReady, pruneAuditions, touchAudition } from "../../../src/structure/audition.js";
import {
  estimateStructureSec,
  STEM_NAMES,
  STRUCTURE_ENGINE,
  STRUCTURE_MAX_SEC,
  STRUCTURE_WARN_SEC,
  type StemName,
  type StructureAnalysis,
  type StructureStage,
} from "../../../src/structure/contract.js";
import { analyseStructure } from "../../../src/structure/engine.js";
import {
  ensureModels,
  MODEL_DISK_BYTES,
  MODEL_DOWNLOAD_BYTES,
  modelsInstalled,
  ModelsUnavailableError,
} from "../../../src/structure/models.js";
import { assertSupportedPlatform } from "../../../src/structure/runtime.js";
import type { ExportContext } from "../export/audio.js";
import type { BeatgridOverride, ModelsStatus, ProgressEvent, SessionPayload } from "../shared/ipc.js";
import { ensurePcmAudio, type FallbackWebAudioDecoder } from "./decoder.js";
import type { DesktopMediaServer } from "./mediaServer.js";

const CUE_ENGINE = "cue-dsp-1";
const DEFAULT_SOURCE_COLOR = 0x5c9ce6;

const STAGE_TEXT: Record<StructureStage, string> = {
  separating: "1/4 Separating stems… (cached for next time)",
  features: "2/4 Extracting features… (cached for next time)",
  structure: "3/4 Finding sections… (cached for next time)",
  beats: "4/4 Tracking beats… (cached for next time)",
};

const percent = (fraction: number) => Math.min(100, Math.max(0, Math.round(fraction * 100)));
const megabytes = (bytes: number) => Math.max(0, Math.round(bytes / 1e6));
const isAbort = (error: unknown): boolean => (error as { name?: unknown } | null)?.name === "AbortError";

function isCueAnalysis(v: unknown): v is CueAnalysis {
  return (
    typeof v === "object" &&
    v !== null &&
    (v as CueAnalysis).engine === CUE_ENGINE &&
    Array.isArray((v as CueAnalysis).novelty) &&
    Array.isArray((v as CueAnalysis).boundaries)
  );
}

function isStructureAnalysis(v: unknown): v is StructureAnalysis {
  return (
    typeof v === "object" &&
    v !== null &&
    (v as StructureAnalysis).engine === STRUCTURE_ENGINE &&
    Array.isArray((v as StructureAnalysis).segments) &&
    Array.isArray((v as StructureAnalysis).beats)
  );
}

function isUnsupportedPlatform(error: unknown): error is Error {
  return error instanceof Error && error.name === "OrtUnsupportedPlatformError";
}

function isTransientDownloadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "ModelChecksumError" ||
    error.name === "ModelsDiskSpaceError" ||
    error.name === "TypeError" ||
    /download|fetch|network|timeout|ECONN|ENOTFOUND|EAI_AGAIN|socket/i.test(error.message)
  );
}

interface StructureRunResult {
  analysis: StructureAnalysis;
  stemsDir: string | null;
  harmony: Harmony | null;
  patterns: PatternFeatures | null;
}

interface BackgroundStructure {
  run: BackgroundRun<StructureRunResult>;
  pace: BackgroundPace;
}

interface TrackState {
  mediaId: string;
  filePath: string;
  trackName: string;
  pcmFile: SharedFile;
  releasePcm: () => Promise<void>;
  previewPath: string;
  audio: PreparedAudio;
  mode: DialogMode;
  cue: CueAnalysis | null;
  structure: StructureAnalysis | null;
  stemsDir: string | null;
  mixHarmony: Harmony | null;
  stemsHarmony: Harmony | null;
  patterns: PatternFeatures | null;
  modeInfo: ModeInfo;
  prefs: StructurePrefs;
  keyInNames: boolean;
  beatgridOverride: BeatgridOverride | null;
}

export class DesktopSessionManager {
  private track: TrackState | null = null;
  private background: BackgroundStructure | null = null;
  private activeOp: AbortController | null = null;
  private readonly packagedModelsDir: string;

  constructor(
    private readonly opts: {
      storageDir: string;
      tempDir: string;
      resourcesRoot: string;
      activity: HostActivity;
      mediaServer: DesktopMediaServer;
      onProgress: (p: ProgressEvent | null) => void;
      fallbackDecoder?: FallbackWebAudioDecoder;
      log?: (...args: unknown[]) => void;
      logError?: (...args: unknown[]) => void;
    },
  ) {
    this.packagedModelsDir = join(opts.resourcesRoot, "models");
  }

  private log(...args: unknown[]): void {
    (this.opts.log ?? console.log)(...args);
  }

  private logError(...args: unknown[]): void {
    (this.opts.logError ?? console.error)(...args);
  }

  private platformStatus(): { supported: boolean; reason: string | null } {
    try {
      assertSupportedPlatform();
      return { supported: true, reason: null };
    } catch (error) {
      if (isUnsupportedPlatform(error)) return { supported: false, reason: error.message };
      return { supported: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  getStorageDir(): string {
    return this.opts.storageDir;
  }

  /** Stops any in-flight background Structure run so cache/stems/models files can be safely moved or cleared on Windows. */
  async prepareForCacheChange(): Promise<void> {
    if (this.background) {
      const bg = this.background;
      this.background = null;
      bg.run.abort();
      await bg.run.settled.catch(() => undefined);
    }
  }

  /** Switches the active cache/storage folder at runtime without requiring an app restart. */
  async setStorageDir(nextStorageDir: string): Promise<void> {
    await this.prepareForCacheChange();
    this.opts.storageDir = nextStorageDir;
    const t = this.track;
    if (t) {
      t.stemsDir = await this.findStems(this.stemFolder(t.audio.hash), false);
      const installed = await modelsInstalled(nextStorageDir).catch(() => false);
      t.modeInfo.structure = {
        ...t.modeInfo.structure,
        needsDownload: !t.structure && !installed,
      };
      this.opts.mediaServer.setMedia({
        mediaId: t.mediaId,
        audioPath: t.audio.previewPath,
        stemsDir: t.stemsDir,
      });
    }
  }

  async getModelsStatus(): Promise<ModelsStatus> {
    const plat = this.platformStatus();
    const installed = await modelsInstalled(this.opts.storageDir).catch(() => false);
    return {
      installed,
      supported: plat.supported,
      reason: plat.reason,
      downloadBytes: MODEL_DOWNLOAD_BYTES,
      diskBytes: MODEL_DISK_BYTES,
      storageDir: this.opts.storageDir,
    };
  }

  getStructureProgress(): StructureProgress {
    const t = this.track;
    const bg = this.background;
    if (!t || !bg || bg.run.key !== t.audio.hash) return { state: "none", percent: 0 };
    if (bg.run.state === "running") return { state: "running", percent: bg.run.progress.percent };
    if (bg.run.state === "done") return { state: "done", percent: 100 };
    if (bg.run.state === "failed") return { state: "failed", percent: 0 };
    return { state: "none", percent: 0 };
  }

  cancelOperation(): void {
    this.activeOp?.abort();
  }

  private async runOp<T>(title: string, fn: (signal: AbortSignal, report: (text: string, pct: number) => void) => Promise<T>): Promise<T | null> {
    this.activeOp?.abort();
    const ac = new AbortController();
    this.activeOp = ac;
    const endBusy = this.opts.activity.begin();
    const report = (text: string, pct: number) => {
      if (!ac.signal.aborted) {
        this.opts.onProgress({ title, text, percent: Math.min(100, Math.max(0, Math.round(pct))), cancellable: true });
      }
    };
    try {
      report("Starting…", 0);
      return await fn(ac.signal, report);
    } catch (error) {
      if (isAbort(error) || ac.signal.aborted) return null;
      throw error;
    } finally {
      endBusy();
      if (this.activeOp === ac) {
        this.activeOp = null;
        this.opts.onProgress(null);
      }
    }
  }

  async downloadModels(): Promise<ModelsStatus> {
    await this.runOp("Downloading analysis models…", async (signal, report) => {
      await ensureModels({
        storageDir: this.opts.storageDir,
        packagedDir: this.packagedModelsDir,
        signal,
        onProgress: (done, total, phase) => {
          const pct = percent(total > 0 ? done / total : 0);
          if (phase === "build") report("Preparing ONNX models…", pct);
          else report(`Downloading model weights… ${megabytes(done)} of ${megabytes(total)} MB`, pct);
        },
      });
    });
    const status = await this.getModelsStatus();
    if (this.track && status.installed) {
      this.track.modeInfo.structure = {
        ...this.track.modeInfo.structure,
        needsDownload: false,
        available: status.supported && this.track.audio.durationSec <= STRUCTURE_MAX_SEC,
        retryable: false,
      };
    }
    return status;
  }

  private stemFolder(hash: string): string | null {
    try {
      return auditionDir(this.opts.storageDir, hash);
    } catch {
      return null;
    }
  }

  private async findStems(dir: string | null, touch: boolean): Promise<string | null> {
    if (!dir) return null;
    try {
      if (!(await auditionReady(dir))) return null;
      if (touch) await touchAudition(dir);
      return dir;
    } catch {
      return null;
    }
  }

  private async harmonyOf(
    req: { hash: string; pace?: BackgroundPace } & ({ source: "mix"; x: Float32Array; rate: number } | { source: "stems"; dir: string }),
    signal?: AbortSignal,
  ): Promise<Harmony | null> {
    try {
      return await cachedHarmony(
        { loadCached, saveCached, logError: (...a) => this.logError(...a) },
        this.opts.storageDir,
        req.hash,
        req.source,
        () => (req.source === "mix" ? mixHarmony(req.x, req.rate, signal, req.pace) : stemsHarmony(req.dir, signal, req.pace)),
      );
    } catch (error) {
      if (isAbort(error)) throw error;
      this.logError(`Song Sections: key detection failed (${req.source}):`, error);
      return null;
    }
  }

  private async patternsOf(
    hash: string,
    analysis: StructureAnalysis,
    audio: PreparedAudio,
    stemsDir: string | null,
    signal?: AbortSignal,
    pace?: BackgroundPace,
  ): Promise<PatternFeatures | null> {
    try {
      return await cachedPatterns(
        { loadCached, saveCached, logError: (...a) => this.logError(...a) },
        { storageDir: this.opts.storageDir, hash, analysis, mix: { x: audio.analysis, rate: audio.analysisRate }, stemsDir, ...(pace ? { pace } : {}) },
        computePatterns,
        signal,
      );
    } catch (error) {
      if (isAbort(error)) throw error;
      this.logError("Song Sections: pattern detection failed:", error);
      return null;
    }
  }

  private async computeModeInfo(durationSec: number, cached: boolean, lastMode: DialogMode): Promise<ModeInfo> {
    const plat = this.platformStatus();
    const tooLong = durationSec > STRUCTURE_MAX_SEC;
    const available = plat.supported && !tooLong;
    const reason = plat.reason ?? (tooLong ? `Structure works on songs up to ${STRUCTURE_MAX_SEC / 60} minutes. Use Cue points for longer recordings.` : null);
    const installed = cached ? true : await modelsInstalled(this.opts.storageDir).catch(() => false);
    return {
      structure: {
        available,
        reason,
        cached,
        needsDownload: !cached && !installed,
        downloadBytes: MODEL_DOWNLOAD_BYTES,
        diskBytes: MODEL_DISK_BYTES,
        estimateSec: estimateStructureSec(durationSec),
        warn: durationSec > STRUCTURE_WARN_SEC,
        retryable: false,
        suggested: available && lastMode === "structure",
      },
    };
  }

  private async releaseTrack(t: TrackState | null): Promise<void> {
    if (!t) return;
    await t.releasePcm().catch(() => undefined);
    await rm(t.previewPath, { force: true }).catch(() => undefined);
  }

  private async runStructureCore(
    t: TrackState,
    signal: AbortSignal,
    report: (text: string, pct: number) => void,
    background?: { noDownload: () => void; pace: BackgroundPace },
  ): Promise<StructureRunResult> {
    const releasePcm = t.pcmFile.retain();
    try {
      const dir = await ensureModels({
        storageDir: this.opts.storageDir,
        packagedDir: this.packagedModelsDir,
        signal,
        onProgress: (done, total, phase) => {
          if (background && done < total) return background.noDownload();
          const pct = percent(total > 0 ? done / total : 0);
          if (phase === "build") report("Preparing ONNX models…", pct);
          else report(`Downloading model weights… ${megabytes(done)} of ${megabytes(total)} MB`, pct);
        },
      });
      throwIfAborted(signal);

      const keep = this.stemFolder(t.audio.hash);
      const analysis = await analyseStructure(
        t.pcmFile.path,
        {
          modelDir: dir,
          tempDir: this.opts.tempDir,
          storageDir: this.opts.storageDir,
          extensionRoot: this.opts.resourcesRoot,
          ...(keep ? { auditionStemsDir: keep } : {}),
          ...(background ? { pace: background.pace } : {}),
        },
        signal,
        (fraction, stage) => report(STAGE_TEXT[stage], percent(fraction)),
      );
      throwIfAborted(signal);

      await saveCached(this.opts.storageDir, t.audio.hash, STRUCTURE_ENGINE, analysis).catch((error) => {
        this.logError("Song Sections: could not save structure cache:", error);
      });

      const kept = await this.findStems(keep, false);
      if (keep) {
        await pruneAuditions(this.opts.storageDir, t.audio.hash).catch((error) => {
          this.logError("Song Sections: could not prune kept stems:", error);
        });
      }

      const harmony = kept
        ? await this.harmonyOf({ hash: t.audio.hash, source: "stems", dir: kept, ...(background ? { pace: background.pace } : {}) }, signal)
        : null;
      throwIfAborted(signal);

      const patterns = await this.patternsOf(t.audio.hash, analysis, t.audio, kept, signal, background?.pace);
      throwIfAborted(signal);

      return { analysis, stemsDir: kept, harmony, patterns };
    } finally {
      await releasePcm().catch(() => undefined);
    }
  }

  private maybeStartBackgroundStructure(t: TrackState): void {
    const s = t.modeInfo.structure;
    if (t.mode !== "cue" || !s.available || t.structure || s.warn || s.needsDownload) return;
    if (this.background && this.background.run.key === t.audio.hash && this.background.run.state === "running") return;

    const pace = backgroundPace(this.opts.activity);
    const run = startBackground<StructureRunResult>(t.audio.hash, (signal, report, abort) =>
      this.runStructureCore(t, signal, report, { noDownload: abort, pace }),
    );
    const bg: BackgroundStructure = { run, pace };
    this.background = bg;
    void run.settled.then(() => {
      if (run.state === "done" && run.result && this.track?.audio.hash === t.audio.hash) {
        this.track.structure = run.result.analysis;
        this.track.stemsDir = run.result.stemsDir;
        this.track.stemsHarmony = run.result.harmony;
        this.track.patterns = run.result.patterns;
        this.track.modeInfo.structure = { ...this.track.modeInfo.structure, cached: true, needsDownload: false };
        this.opts.mediaServer.setMedia({
          mediaId: this.track.mediaId,
          audioPath: this.track.audio.previewPath,
          stemsDir: this.track.stemsDir,
        });
      }
    });
  }

  private buildSessionPayload(t: TrackState): SessionPayload {
    this.opts.mediaServer.setMedia({
      mediaId: t.mediaId,
      audioPath: t.audio.previewPath,
      stemsDir: t.stemsDir,
    });

    const bgRunning =
      t.mode === "cue" &&
      this.background?.run.key === t.audio.hash &&
      this.background.run.state === "running";

    const effectiveBpm = t.beatgridOverride?.bpm ?? t.structure?.bpm ?? null;
    const effectiveBeats = t.beatgridOverride?.beats ?? t.structure?.beats;
    const effectiveDownbeats = t.beatgridOverride?.downbeats ?? t.structure?.downbeats;

    const audioUrl = `media/${t.mediaId}/audio.wav`;
    const base = {
      view: "arrangement" as const,
      clipName: t.trackName,
      durationSec: t.audio.durationSec,
      audioUrl,
      waveform: t.audio.waveform,
      sourceColor: DEFAULT_SOURCE_COLOR,
      output: "both" as const,
      warpNote: false,
      tempo: effectiveBpm ?? undefined,
      modes: {
        structure: { ...t.modeInfo.structure, background: bgRunning },
      },
      harmony: t.mode === "structure" && t.stemsDir && t.stemsHarmony ? t.stemsHarmony : t.mixHarmony,
      setScale: null,
      keyInNames: t.keyInNames,
    };

    let payload: DialogPayload;
    if (t.mode === "structure" && t.structure) {
      const stemUrls = t.stemsDir
        ? (Object.fromEntries(STEM_NAMES.map((s) => [s, `media/${t.mediaId}/stems/${s}.wav`])) as Record<StemName, string>)
        : null;
      // Standalone has no Live bar grid, so snapTarget uses downbeats.
      const prefs: StructurePrefs = { ...t.prefs, snapTarget: "downbeats" };
      const effectiveAnalysis: StructureAnalysis = t.beatgridOverride
        ? {
            ...t.structure,
            bpm: t.beatgridOverride.bpm,
            beats: t.beatgridOverride.beats,
            downbeats: t.beatgridOverride.downbeats,
          }
        : t.structure;
      payload = {
        ...base,
        ...prefs,
        mode: "structure",
        analysis: effectiveAnalysis,
        barGrid: null,
        beatGrid: null,
        stemUrls,
        patterns: t.patterns,
      };
    } else {
      const sg =
        effectiveBeats && effectiveDownbeats
          ? { beats: effectiveBeats, downbeats: effectiveDownbeats }
          : null;
      payload = {
        ...base,
        mode: "cue",
        novelty: t.cue!.novelty,
        blocksPerSec: t.cue!.blocksPerSec,
        boundaries: t.cue!.boundaries,
        granularity: DEFAULT_GRANULARITY,
        colorMode: "gradient",
        beatGrid: null,
        barGrid: null,
        structureGrid: sg,
        snap: false,
      };
    }

    return {
      sessionKey: `${t.mediaId}:${t.mode}:${t.stemsDir ? "stems" : "nostems"}:${Date.now()}`,
      filePath: t.filePath,
      trackName: t.trackName,
      payload,
      hasStems: t.stemsDir !== null,
      bpm: effectiveBpm,
      beats: effectiveBeats,
      downbeats: effectiveDownbeats,
      beatgridOverride: t.beatgridOverride,
    };
  }

  async openFile(filePath: string): Promise<SessionPayload | null> {
    const result = await this.runOp("Opening audio file…", async (signal, report) => {
      await mkdir(this.opts.tempDir, { recursive: true });
      const settings = await loadSettings(this.opts.storageDir);

      report("Decoding audio…", 5);
      const decoded = await ensurePcmAudio({
        inputPath: filePath,
        tempDir: this.opts.tempDir,
        resourcesRoot: this.opts.resourcesRoot,
        signal,
        fallbackDecoder: this.opts.fallbackDecoder,
      });
      const pcmFile = sharedFile(decoded.pcmPath, (p) => (decoded.temporary ? rm(p, { force: true }).catch(() => undefined) : Promise.resolve()));
      const releasePcm = pcmFile.retain();
      const previewPath = join(this.opts.tempDir, `preview-${randomUUID()}.wav`);

      try {
        throwIfAborted(signal);
        report("Preparing waveform and preview…", 20);
        const audio = await prepareAudio(pcmFile.path, previewPath);
        throwIfAborted(signal);

        // Abort any background Structure analysis belonging to a different song.
        const oldBg = this.background;
        if (oldBg && oldBg.run.key !== audio.hash) {
          oldBg.run.abort();
          void oldBg.run.settled.then(() => {
            if (this.background === oldBg) this.background = null;
          });
          await settledOrAborted(oldBg.run.settled, signal);
        }
        throwIfAborted(signal);

        report("Checking cached analyses…", 40);
        const cachedCue = await loadCached<CueAnalysis>(this.opts.storageDir, audio.hash, CUE_ENGINE);
        let cue: CueAnalysis | null = isCueAnalysis(cachedCue) ? cachedCue : null;

        const cachedStruct = await loadCached<StructureAnalysis>(this.opts.storageDir, audio.hash, STRUCTURE_ENGINE);
        let structure: StructureAnalysis | null = isStructureAnalysis(cachedStruct) ? cachedStruct : null;
        let stemsDir: string | null = structure ? await this.findStems(this.stemFolder(audio.hash), true) : null;

        const modeInfo = await this.computeModeInfo(audio.durationSec, structure !== null, settings.lastMode);
        const mode: DialogMode =
          modeInfo.structure.available && modeInfo.structure.cached && settings.lastMode === "structure" ? "structure" : "cue";

        if (mode === "cue" && !cue) {
          cue = await analyseCue(audio, signal, (f) => report("Analyzing cue points…", 45 + Math.round(45 * f)));
          throwIfAborted(signal);
          await saveCached(this.opts.storageDir, audio.hash, CUE_ENGINE, cue).catch((err) => {
            this.logError("Song Sections: could not cache cue analysis:", err);
          });
        }

        report("Detecting musical key…", 92);
        const mixH = await this.harmonyOf({ hash: audio.hash, source: "mix", x: audio.analysis, rate: audio.analysisRate }, signal);
        const stemsH = stemsDir ? await this.harmonyOf({ hash: audio.hash, source: "stems", dir: stemsDir }, signal) : null;
        const patterns = structure ? await this.patternsOf(audio.hash, structure, audio, stemsDir, signal) : null;
        throwIfAborted(signal);

        report("Ready", 100);
        const ext = extname(filePath);
        const trackName = basename(filePath, ext) || basename(filePath);
        const nextTrack: TrackState = {
          mediaId: randomUUID(),
          filePath,
          trackName,
          pcmFile,
          releasePcm,
          previewPath,
          audio,
          mode,
          cue,
          structure,
          stemsDir,
          mixHarmony: mixH,
          stemsHarmony: stemsH,
          patterns,
          modeInfo,
          prefs: { ...(settings.structure ?? DEFAULT_STRUCTURE_PREFS), snapTarget: "downbeats" },
          keyInNames: settings.keyInNames ?? true,
          beatgridOverride: null,
        };
        return nextTrack;
      } catch (err) {
        await releasePcm().catch(() => undefined);
        await rm(previewPath, { force: true }).catch(() => undefined);
        throw err;
      }
    });

    if (!result) return null;
    const prev = this.track;
    this.track = result;
    await this.releaseTrack(prev);
    this.maybeStartBackgroundStructure(result);
    return this.buildSessionPayload(result);
  }

  async savePreferences(mode: DialogMode, prefs?: StructurePrefs, keyInNames?: boolean): Promise<void> {
    const t = this.track;
    if (t) {
      if (prefs) t.prefs = { ...prefs, snapTarget: "downbeats" };
      if (keyInNames !== undefined) t.keyInNames = keyInNames;
    }
    const existing = await loadSettings(this.opts.storageDir);
    await saveSettings(this.opts.storageDir, {
      lastMode: mode,
      structure: mode === "structure" && prefs ? prefs : existing.structure,
      ...(keyInNames !== undefined ? { keyInNames } : existing.keyInNames !== undefined ? { keyInNames: existing.keyInNames } : {}),
    }).catch((err) => this.logError("Song Sections: could not save settings:", err));
  }

  async switchMode(
    target: DialogMode,
    opts?: { download?: boolean; prefs?: StructurePrefs; keyInNames?: boolean },
  ): Promise<SessionPayload | null> {
    const t = this.track;
    if (!t) return null;
    if (opts?.prefs) t.prefs = { ...opts.prefs, snapTarget: "downbeats" };
    if (opts?.keyInNames !== undefined) t.keyInNames = opts.keyInNames;

    if (target === "cue") {
      if (!t.cue) {
        const computed = await this.runOp("Analyzing cue points…", async (signal, report) => {
          const c = await analyseCue(t.audio, signal, (f) => report("Analyzing cue points…", Math.round(100 * f)));
          throwIfAborted(signal);
          await saveCached(this.opts.storageDir, t.audio.hash, CUE_ENGINE, c).catch(() => undefined);
          return c;
        });
        if (!computed) return this.buildSessionPayload(t);
        t.cue = computed;
      }
      t.mode = "cue";
      await this.savePreferences("cue", t.prefs, t.keyInNames);
      return this.buildSessionPayload(t);
    }

    // Switching to Structure
    if (t.structure) {
      if (!t.patterns) {
        const pats = await this.runOp("Analyzing stem patterns…", async (signal, report) => {
          report("Finding repeating patterns…", 50);
          return await this.patternsOf(t.audio.hash, t.structure!, t.audio, t.stemsDir, signal);
        });
        if (pats) t.patterns = pats;
      }
      t.mode = "structure";
      await this.savePreferences("structure", t.prefs, t.keyInNames);
      return this.buildSessionPayload(t);
    }

    // Check if background Structure run is already done or in-flight for this track
    const bg = this.background?.run.key === t.audio.hash ? this.background : null;
    if (bg && bg.run.state === "done" && bg.run.result) {
      t.structure = bg.run.result.analysis;
      t.stemsDir = bg.run.result.stemsDir;
      t.stemsHarmony = bg.run.result.harmony;
      t.patterns = bg.run.result.patterns;
      t.modeInfo.structure = { ...t.modeInfo.structure, cached: true, needsDownload: false };
      t.mode = "structure";
      await this.savePreferences("structure", t.prefs, t.keyInNames);
      return this.buildSessionPayload(t);
    }

    try {
      const runResult = await this.runOp("Analyzing song structure…", async (signal, report) => {
        if (bg && bg.run.state === "running") {
          const detach = bg.pace.attach();
          const unwatch = bg.run.watch((text, pct) => report(text, pct));
          report(bg.run.progress.text || "Analyzing structure…", bg.run.progress.percent);
          try {
            await settledOrAborted(bg.run.settled, signal);
            throwIfAborted(signal);
            const finalState = bg.run.state as BackgroundState;
            if (finalState === "done" && bg.run.result) return bg.run.result;
            if (finalState === "failed" && bg.run.error) throw bg.run.error;
          } finally {
            unwatch();
            detach();
          }
        }
        return await this.runStructureCore(t, signal, report);
      });

      if (!runResult) {
        // User cancelled foreground progress; keep current mode (background keeps going if it was running)
        return this.buildSessionPayload(t);
      }

      t.structure = runResult.analysis;
      t.stemsDir = runResult.stemsDir;
      t.stemsHarmony = runResult.harmony;
      t.patterns = runResult.patterns;
      t.modeInfo.structure = { ...t.modeInfo.structure, available: true, reason: null, cached: true, needsDownload: false, retryable: false };
      t.mode = "structure";
      await this.savePreferences("structure", t.prefs, t.keyInNames);
      return this.buildSessionPayload(t);
    } catch (error) {
      if (isUnsupportedPlatform(error)) {
        t.modeInfo.structure = { ...t.modeInfo.structure, available: false, reason: error.message, retryable: false };
        return this.buildSessionPayload(t);
      }
      if (isTransientDownloadError(error)) {
        t.modeInfo.structure = { ...t.modeInfo.structure, available: false, reason: (error as Error).message, retryable: true };
        return this.buildSessionPayload(t);
      }
      if (error instanceof ModelsUnavailableError) {
        t.modeInfo.structure = { ...t.modeInfo.structure, available: false, reason: error.message, retryable: false };
        return this.buildSessionPayload(t);
      }
      throw error;
    }
  }

  async reanalyse(prefs?: StructurePrefs, keyInNames?: boolean): Promise<SessionPayload | null> {
    const t = this.track;
    if (!t) return null;
    if (prefs) t.prefs = { ...prefs, snapTarget: "downbeats" };
    if (keyInNames !== undefined) t.keyInNames = keyInNames;

    const prevStructure = t.structure;
    const prevStems = t.stemsDir;
    const prevHarmony = t.stemsHarmony;
    const prevPatterns = t.patterns;

    if (this.background?.run.key === t.audio.hash && this.background.run.state !== "running") {
      this.background = null;
    }

    t.structure = null;
    t.stemsDir = null;
    t.stemsHarmony = null;
    t.patterns = null;

    try {
      const next = await this.switchMode("structure", { prefs: t.prefs, keyInNames: t.keyInNames });
      if (!t.structure) {
        // Cancelled: restore previous analysis
        t.structure = prevStructure;
        t.stemsDir = prevStems;
        t.stemsHarmony = prevHarmony;
        t.patterns = prevPatterns;
        return this.buildSessionPayload(t);
      }
      return next;
    } catch (err) {
      t.structure = prevStructure;
      t.stemsDir = prevStems;
      t.stemsHarmony = prevHarmony;
      t.patterns = prevPatterns;
      throw err;
    }
  }

  applyBeatgridOverride(override: BeatgridOverride | null): SessionPayload | null {
    const t = this.track;
    if (!t) return null;
    t.beatgridOverride = override;
    return this.buildSessionPayload(t);
  }

  getExportContext(): ExportContext | null {
    const t = this.track;
    if (!t) return null;
    return {
      trackName: t.trackName,
      audioFileName: basename(t.filePath),
      audioFilePath: t.filePath,
      mixPath: t.pcmFile.path,
      durationSec: t.audio.durationSec,
      mode: t.mode,
      stemsDir: t.stemsDir,
      harmony: t.mode === "structure" && t.stemsDir && t.stemsHarmony ? t.stemsHarmony : t.mixHarmony,
      bpm: t.beatgridOverride?.bpm ?? t.structure?.bpm ?? null,
      beats: t.beatgridOverride?.beats ?? t.structure?.beats,
      downbeats: t.beatgridOverride?.downbeats ?? t.structure?.downbeats,
    };
  }

  async dispose(): Promise<void> {
    this.activeOp?.abort();
    if (this.background) {
      this.background.run.abort();
      await this.background.run.settled.catch(() => undefined);
      this.background = null;
    }
    await this.releaseTrack(this.track);
    this.track = null;
  }
}
