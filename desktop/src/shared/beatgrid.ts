/**
 * Interactive Beatgrid & Per-Bar Downbeat Warp math (ported from beatgrid-studio).
 *
 * Guarantees:
 *  - Every warp marker falls strictly on a downbeat (bar === 1).
 *  - Tempo is measured every bar from consecutive downbeats in Bar-Warp mode.
 *  - Beat timestamps are quantized onto Rekordbox's integer sample lattice (44100 Hz or 11025 Hz)
 *    with floor-truncated microseconds (`us = pos * 1_000_000n / unit`).
 */

export type LatticeUnit = 44100 | 11025;
export type GridMode = "warp" | "constant";

export interface WarpMarker {
  bar_number: number;
  beat_index: number;
  time: number;
  us: number;
  bpm: number;
  bpm_x100: number;
  bar: 1;
}

export interface BeatEntry {
  index: number;
  bar: number;
  bar_number: number;
  /** BPM * 100 (Rekordbox PQTZ integer representation). */
  bpm: number;
  /** Truncated sample-lattice microseconds. */
  us: number;
  /** Seconds (`us / 1_000_000`). */
  time: number;
  is_warp_marker: boolean;
}

export interface BeatGrid {
  mode: GridMode;
  bpm: number;
  bpm_x100: number;
  phase: number;
  beats_per_bar: number;
  downbeat_offset: number;
  unit: LatticeUnit;
  count: number;
  first: number;
  warp_markers: WarpMarker[];
  beats: BeatEntry[];
}

/** Compact serializable beatgrid override sent across Electron IPC and applied to session & exports. */
export interface BeatgridOverride {
  bpm: number;
  beats: number[];
  downbeats: number[];
  mode: GridMode;
  unit: LatticeUnit;
  beatsPerBar: number;
}

export interface PlayheadBeatInfo {
  barNumber: number;
  beatInBar: number;
  beatIndex: number;
  barBpm: number;
  isDownbeat: boolean;
  progressInBeat: number;
}

function quantizeLatticeUs(timeSec: number, unit: LatticeUnit): number {
  const pos = BigInt(Math.max(0, Math.floor(timeSec * unit + 0.5)));
  return Number((pos * 1_000_000n) / BigInt(unit));
}

function median(values: number[]): number {
  if (values.length === 0) return 120;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * Build a warped beatgrid from an ordered list of downbeat timestamps.
 * Every warp marker falls strictly on a downbeat (bar === 1) and tempo is measured every bar.
 */
export function buildBarWarpGrid(params: {
  downbeatTimes: readonly number[];
  duration: number;
  beats_per_bar: number;
  unit: LatticeUnit;
  fallbackBpm?: number;
}): BeatGrid {
  const bpb = Math.max(1, Math.round(params.beats_per_bar || 4));
  const unit: LatticeUnit = params.unit === 11025 ? 11025 : 44100;
  const duration = Math.max(0.1, params.duration);
  const fallbackBpm = Math.max(20, Math.min(300, params.fallbackBpm || 120));

  const sorted = [...params.downbeatTimes]
    .filter((t) => Number.isFinite(t) && t >= 0 && t <= duration + 0.05)
    .sort((a, b) => a - b);

  const downbeats: number[] = [];
  for (const t of sorted) {
    if (downbeats.length === 0 || t - downbeats[downbeats.length - 1] >= 0.15) {
      downbeats.push(t);
    }
  }

  if (downbeats.length === 0) {
    const barDur = (60 / fallbackBpm) * bpb;
    for (let t = 0; t <= duration + 0.03; t += barDur) {
      downbeats.push(t);
    }
  }

  const spans: number[] = [];
  for (let i = 0; i + 1 < downbeats.length; i++) {
    spans.push(downbeats[i + 1] - downbeats[i]);
  }
  const medBarDur = Math.max(0.25, spans.length > 0 ? median(spans) : (60 / fallbackBpm) * bpb);

  // Back-fill leading bars if first downbeat is >= 1 full bar from 0
  const firstSpan = Math.max(0.25, Math.min(spans.length > 0 ? spans[0] : medBarDur, medBarDur * 1.5));
  while (downbeats[0] - firstSpan >= 0) {
    downbeats.unshift(downbeats[0] - firstSpan);
  }

  // Forward-fill trailing bars to cover the full duration
  const lastSpan = Math.max(0.25, Math.min(spans.length > 0 ? spans[spans.length - 1] : medBarDur, medBarDur * 1.5));
  while (downbeats[downbeats.length - 1] + lastSpan <= duration + 0.03) {
    downbeats.push(downbeats[downbeats.length - 1] + lastSpan);
  }

  const beats: BeatEntry[] = [];
  const warpMarkers: WarpMarker[] = [];
  const measuredBarBpms: number[] = [];
  let beatIdx = 0;

  for (let barIdx = 0; barIdx < downbeats.length; barIdx++) {
    const start = downbeats[barIdx];
    const hasNext = barIdx + 1 < downbeats.length;
    const barDur = hasNext
      ? Math.max(0.1, downbeats[barIdx + 1] - start)
      : barIdx > 0
        ? Math.max(0.1, start - downbeats[barIdx - 1])
        : medBarDur;

    const barBpm = Math.max(20, Math.min(300, (60 * bpb) / barDur));
    const bpmX100 = Math.round(barBpm * 100);
    if (hasNext || downbeats.length === 1) {
      measuredBarBpms.push(barBpm);
    }

    const downUs = quantizeLatticeUs(start, unit);
    const downTime = downUs / 1_000_000;

    warpMarkers.push({
      bar_number: barIdx + 1,
      beat_index: beatIdx,
      time: downTime,
      us: downUs,
      bpm: Number(barBpm.toFixed(4)),
      bpm_x100: bpmX100,
      bar: 1,
    });

    const beatStep = barDur / bpb;
    for (let sub = 0; sub < bpb; sub++) {
      const tBeat = start + sub * beatStep;
      if (sub > 0 && tBeat > duration + 0.03) break;
      const us = quantizeLatticeUs(tBeat, unit);
      beats.push({
        index: beatIdx,
        bar: sub + 1,
        bar_number: barIdx + 1,
        bpm: bpmX100,
        us,
        time: us / 1_000_000,
        is_warp_marker: sub === 0,
      });
      beatIdx++;
    }
  }

  const avgBpm = median(measuredBarBpms);
  const firstTime = beats[0]?.time ?? 0;

  return {
    mode: "warp",
    bpm: Number(avgBpm.toFixed(4)),
    bpm_x100: Math.round(avgBpm * 100),
    phase: firstTime,
    beats_per_bar: bpb,
    downbeat_offset: 0,
    unit,
    count: beats.length,
    first: firstTime,
    warp_markers: warpMarkers,
    beats,
  };
}

/**
 * Constant-BPM beatgrid where Beat 0 and every warp marker strictly fall on a downbeat (bar === 1).
 */
export function buildConstantGrid(params: {
  duration: number;
  bpm: number;
  phase: number;
  beats_per_bar: number;
  downbeat_offset: number;
  unit: LatticeUnit;
}): BeatGrid {
  const bpm = Math.max(20, Math.min(300, Number(params.bpm) || 120));
  const period = 60 / bpm;
  const bpb = Math.max(1, Math.round(params.beats_per_bar || 4));
  const unit: LatticeUnit = params.unit === 11025 ? 11025 : 44100;
  const offset = ((Math.round(params.downbeat_offset) % bpb) + bpb) % bpb;

  let phase = params.phase % period;
  if (phase < 0) phase += period;

  const beatsToDownbeat = ((-offset % bpb) + bpb) % bpb;
  const barPeriod = period * bpb;
  let downbeatPhase = (phase + beatsToDownbeat * period) % barPeriod;
  if (downbeatPhase < 0) downbeatPhase += barPeriod;

  const duration = Math.max(0.1, params.duration);
  const count = Math.max(1, Math.floor((duration + 0.03 - downbeatPhase) / period) + 1);

  const startPos = downbeatPhase * unit;
  const stepPos = period * unit;
  const bpmX100 = Math.round(bpm * 100);
  const unitBig = BigInt(unit);

  const beats: BeatEntry[] = new Array(count);
  const warpMarkers: WarpMarker[] = [];

  for (let i = 0; i < count; i++) {
    const pos = BigInt(Math.floor(startPos + i * stepPos + 0.5));
    const us = Number((pos * 1_000_000n) / unitBig);
    const beatInBar = (i % bpb) + 1;
    const barNum = Math.floor(i / bpb) + 1;
    const time = us / 1_000_000;
    const isDown = beatInBar === 1;

    beats[i] = {
      index: i,
      bar: beatInBar,
      bar_number: barNum,
      bpm: bpmX100,
      us,
      time,
      is_warp_marker: isDown,
    };

    if (isDown) {
      warpMarkers.push({
        bar_number: barNum,
        beat_index: i,
        time,
        us,
        bpm: Number(bpm.toFixed(4)),
        bpm_x100: bpmX100,
        bar: 1,
      });
    }
  }

  return {
    mode: "constant",
    bpm: Number(bpm.toFixed(4)),
    bpm_x100: bpmX100,
    phase: beats.length > 0 ? beats[0].time : downbeatPhase,
    beats_per_bar: bpb,
    downbeat_offset: 0,
    unit,
    count: beats.length,
    first: beats.length > 0 ? beats[0].time : downbeatPhase,
    warp_markers: warpMarkers,
    beats,
  };
}

/**
 * Builds an initial editable BeatGrid from Song Sections' detected structure data
 * (or falls back to a constant 120 BPM grid when in Cue mode before Structure analysis).
 */
export function buildInitialBeatGrid(params: {
  durationSec: number;
  bpm?: number | null;
  beats?: readonly number[];
  downbeats?: readonly number[];
  mode?: GridMode;
  beatsPerBar?: number;
  unit?: LatticeUnit;
}): BeatGrid {
  const duration = Math.max(0.1, params.durationSec);
  const bpb = Math.max(1, Math.round(params.beatsPerBar ?? 4));
  const unit: LatticeUnit = params.unit === 11025 ? 11025 : 44100;
  const fallbackBpm = params.bpm && Number.isFinite(params.bpm) && params.bpm >= 20 && params.bpm <= 300 ? params.bpm : 120;

  if (params.mode === "constant") {
    const phase = params.downbeats?.[0] ?? params.beats?.[0] ?? 0;
    return buildConstantGrid({
      duration,
      bpm: fallbackBpm,
      phase,
      beats_per_bar: bpb,
      downbeat_offset: 0,
      unit,
    });
  }

  if (params.downbeats && params.downbeats.length >= 2) {
    return buildBarWarpGrid({
      downbeatTimes: params.downbeats,
      duration,
      beats_per_bar: bpb,
      unit,
      fallbackBpm,
    });
  }

  if (params.beats && params.beats.length >= bpb) {
    const derivedDownbeats: number[] = [];
    for (let i = 0; i < params.beats.length; i += bpb) {
      derivedDownbeats.push(params.beats[i]);
    }
    return buildBarWarpGrid({
      downbeatTimes: derivedDownbeats,
      duration,
      beats_per_bar: bpb,
      unit,
      fallbackBpm,
    });
  }

  return buildConstantGrid({
    duration,
    bpm: fallbackBpm,
    phase: 0,
    beats_per_bar: bpb,
    downbeat_offset: 0,
    unit,
  });
}

/** Converts an edited BeatGrid into the compact BeatgridOverride used by Song Sections session & exports. */
export function beatGridToOverride(grid: BeatGrid): BeatgridOverride {
  return {
    bpm: Number(grid.bpm.toFixed(4)),
    beats: grid.beats.map((b) => b.time),
    downbeats: getDownbeatTimes(grid),
    mode: grid.mode,
    unit: grid.unit,
    beatsPerBar: grid.beats_per_bar,
  };
}

/** Extract ordered downbeat warp marker timestamps from any BeatGrid. */
export function getDownbeatTimes(grid: BeatGrid): number[] {
  if (grid.warp_markers && grid.warp_markers.length > 0) {
    return grid.warp_markers.map((m) => m.time);
  }
  return grid.beats.filter((b) => b.bar === 1).map((b) => b.time);
}

/**
 * Move a single bar's downbeat warp marker (0-based barIndex) to newTimeSec.
 * Warps the preceding bar and this bar smoothly while keeping all other bar downbeats anchored.
 */
export function moveWarpMarker(grid: BeatGrid, duration: number, barIndex: number, newTimeSec: number): BeatGrid {
  const markers = getDownbeatTimes(grid);
  if (barIndex < 0 || barIndex >= markers.length) return grid;

  const minGap = 0.25;
  const minT = barIndex > 0 ? markers[barIndex - 1] + minGap : 0;
  const maxT = barIndex + 1 < markers.length ? markers[barIndex + 1] - minGap : duration;
  const clamped = Math.max(minT, Math.min(maxT, newTimeSec));

  const nextMarkers = [...markers];
  nextMarkers[barIndex] = clamped;

  return buildBarWarpGrid({
    downbeatTimes: nextMarkers,
    duration,
    beats_per_bar: grid.beats_per_bar,
    unit: grid.unit,
    fallbackBpm: grid.bpm,
  });
}

/** Warp the nearest bar downbeat marker directly onto playheadTime. */
export function warpNearestDownbeatToTime(grid: BeatGrid, duration: number, playheadTime: number): BeatGrid {
  const markers = getDownbeatTimes(grid);
  if (markers.length === 0) return grid;

  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < markers.length; i++) {
    const d = Math.abs(markers[i] - playheadTime);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
    }
  }
  return moveWarpMarker(grid, duration, bestIdx, playheadTime);
}

/** Shift grid phase by deltaMs milliseconds while preserving downbeat alignment every bar. */
export function nudgeGridPhase(grid: BeatGrid, duration: number, deltaMs: number): BeatGrid {
  const deltaSec = deltaMs / 1000;
  if (grid.mode === "warp") {
    const shifted = getDownbeatTimes(grid)
      .map((t) => t + deltaSec)
      .filter((t) => t >= 0 && t <= duration + 0.05);
    return buildBarWarpGrid({
      downbeatTimes: shifted,
      duration,
      beats_per_bar: grid.beats_per_bar,
      unit: grid.unit,
      fallbackBpm: grid.bpm,
    });
  }

  const barPeriod = (60 / grid.bpm) * grid.beats_per_bar;
  let nextPhase = (grid.phase + deltaSec) % barPeriod;
  if (nextPhase < 0) nextPhase += barPeriod;

  return buildConstantGrid({
    duration,
    bpm: grid.bpm,
    phase: nextPhase,
    beats_per_bar: grid.beats_per_bar,
    downbeat_offset: 0,
    unit: grid.unit,
  });
}

/**
 * Adjust BPM while anchoring at anchorTime.
 * In warp mode, scales all bar downbeat intervals around the anchor downbeat so
 * relative bar warps are preserved while the global tempo updates cleanly.
 */
export function adjustGridBpm(grid: BeatGrid, duration: number, newBpm: number, anchorTime?: number): BeatGrid {
  const clampedBpm = Math.max(20, Math.min(300, Number(newBpm.toFixed(4))));

  if (grid.mode === "warp") {
    const markers = getDownbeatTimes(grid);
    if (markers.length >= 2 && grid.bpm > 0) {
      const ratio = grid.bpm / clampedBpm;
      let anchorIdx = 0;
      if (anchorTime !== undefined) {
        let bestD = Infinity;
        for (let i = 0; i < markers.length; i++) {
          const d = Math.abs(markers[i] - anchorTime);
          if (d < bestD) {
            bestD = d;
            anchorIdx = i;
          }
        }
      }
      const anchor = markers[anchorIdx];
      const scaled = markers
        .map((t) => anchor + (t - anchor) * ratio)
        .filter((t) => t >= 0 && t <= duration + 0.05);
      return buildBarWarpGrid({
        downbeatTimes: scaled,
        duration,
        beats_per_bar: grid.beats_per_bar,
        unit: grid.unit,
        fallbackBpm: clampedBpm,
      });
    }
  }

  const newBarPeriod = (60 / clampedBpm) * grid.beats_per_bar;
  if (anchorTime !== undefined && grid.warp_markers.length > 0) {
    let nearest = grid.warp_markers[0];
    let bestD = Infinity;
    for (const m of grid.warp_markers) {
      const d = Math.abs(m.time - anchorTime);
      if (d < bestD) {
        bestD = d;
        nearest = m;
      }
    }
    const barsBefore = Math.floor(nearest.time / newBarPeriod);
    const newPhase = nearest.time - barsBefore * newBarPeriod;
    return buildConstantGrid({
      duration,
      bpm: clampedBpm,
      phase: newPhase,
      beats_per_bar: grid.beats_per_bar,
      downbeat_offset: 0,
      unit: grid.unit,
    });
  }

  return buildConstantGrid({
    duration,
    bpm: clampedBpm,
    phase: grid.phase,
    beats_per_bar: grid.beats_per_bar,
    downbeat_offset: 0,
    unit: grid.unit,
  });
}

/**
 * Halve (0.5x) or double (2x) the tempo, keeping every warp marker strictly on a downbeat.
 */
export function scaleGridTempo(grid: BeatGrid, duration: number, factor: 0.5 | 2): BeatGrid {
  if (grid.mode === "warp") {
    const markers = getDownbeatTimes(grid);
    if (markers.length >= 2) {
      let nextMarkers: number[];
      if (factor === 0.5) {
        nextMarkers = markers.filter((_, i) => i % 2 === 0);
      } else {
        nextMarkers = [];
        for (let i = 0; i < markers.length; i++) {
          nextMarkers.push(markers[i]);
          if (i + 1 < markers.length) {
            nextMarkers.push((markers[i] + markers[i + 1]) / 2);
          }
        }
      }
      return buildBarWarpGrid({
        downbeatTimes: nextMarkers,
        duration,
        beats_per_bar: grid.beats_per_bar,
        unit: grid.unit,
        fallbackBpm: grid.bpm * factor,
      });
    }
  }

  const firstDownbeat = grid.warp_markers[0] ?? grid.beats[0];
  return adjustGridBpm(grid, duration, grid.bpm * factor, firstDownbeat ? firstDownbeat.time : grid.phase);
}

/** Set Beat 1 (downbeat) at playheadTime. */
export function setDownbeatAtTime(grid: BeatGrid, duration: number, playheadTime: number, snapPhase: boolean): BeatGrid {
  const bpb = grid.beats_per_bar;

  if (grid.mode === "warp") {
    const nearest = findNearestBeat(grid.beats, playheadTime);
    if (!nearest) return grid;
    const delta = snapPhase ? playheadTime - nearest.time : 0;
    const targetMod = nearest.index % bpb;
    const downbeatTimes = grid.beats
      .filter((b) => b.index % bpb === targetMod)
      .map((b) => b.time + delta)
      .filter((t) => t >= 0 && t <= duration + 0.05);

    return buildBarWarpGrid({
      downbeatTimes,
      duration,
      beats_per_bar: bpb,
      unit: grid.unit,
      fallbackBpm: grid.bpm,
    });
  }

  const barPeriod = (60 / grid.bpm) * bpb;
  if (snapPhase) {
    const barsBefore = Math.floor(Math.max(0, playheadTime) / barPeriod);
    const newPhase = Math.max(0, playheadTime) - barsBefore * barPeriod;
    return buildConstantGrid({
      duration,
      bpm: grid.bpm,
      phase: newPhase,
      beats_per_bar: bpb,
      downbeat_offset: 0,
      unit: grid.unit,
    });
  }

  const nearest = findNearestBeat(grid.beats, playheadTime);
  if (!nearest) return grid;
  const newPhase = nearest.time % barPeriod;
  return buildConstantGrid({
    duration,
    bpm: grid.bpm,
    phase: newPhase,
    beats_per_bar: bpb,
    downbeat_offset: 0,
    unit: grid.unit,
  });
}

/** Shift downbeat numbering by delta beats (+1/-1). */
export function cycleBarPhase(grid: BeatGrid, duration: number, delta: number): BeatGrid {
  const bpb = grid.beats_per_bar;
  const shift = ((delta % bpb) + bpb) % bpb;
  if (shift === 0 || grid.beats.length === 0) return grid;

  if (grid.mode === "warp") {
    const downbeatTimes = grid.beats.filter((b) => b.index % bpb === shift).map((b) => b.time);
    return buildBarWarpGrid({
      downbeatTimes,
      duration,
      beats_per_bar: bpb,
      unit: grid.unit,
      fallbackBpm: grid.bpm,
    });
  }

  const beatPeriod = 60 / grid.bpm;
  const barPeriod = beatPeriod * bpb;
  const nextPhase = (grid.phase + shift * beatPeriod) % barPeriod;
  return buildConstantGrid({
    duration,
    bpm: grid.bpm,
    phase: nextPhase,
    beats_per_bar: bpb,
    downbeat_offset: 0,
    unit: grid.unit,
  });
}

/** Rebuild grid with a different sample lattice unit (44100 or 11025 Hz). */
export function changeGridUnit(grid: BeatGrid, duration: number, unit: LatticeUnit): BeatGrid {
  if (grid.mode === "warp") {
    return buildBarWarpGrid({
      downbeatTimes: getDownbeatTimes(grid),
      duration,
      beats_per_bar: grid.beats_per_bar,
      unit,
      fallbackBpm: grid.bpm,
    });
  }
  return buildConstantGrid({
    duration,
    bpm: grid.bpm,
    phase: grid.phase,
    beats_per_bar: grid.beats_per_bar,
    downbeat_offset: 0,
    unit,
  });
}

/** Binary search for the beat closest to targetTime. */
export function findNearestBeat(beats: readonly BeatEntry[], targetTime: number): BeatEntry | null {
  if (beats.length === 0) return null;
  let lo = 0;
  let hi = beats.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (beats[mid].time < targetTime) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (lo > 0 && Math.abs(beats[lo - 1].time - targetTime) <= Math.abs(beats[lo].time - targetTime)) {
    return beats[lo - 1];
  }
  return beats[lo];
}

/** Compute live Bar.Beat & current-bar measured BPM readout for a given playback time. */
export function getBeatAtTime(grid: BeatGrid | undefined, timeSec: number): PlayheadBeatInfo {
  if (!grid || grid.beats.length === 0) {
    return {
      barNumber: 1,
      beatInBar: 1,
      beatIndex: 0,
      barBpm: 120,
      isDownbeat: true,
      progressInBeat: 0,
    };
  }
  const beats = grid.beats;
  let lo = 0;
  let hi = beats.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (beats[mid].time <= timeSec) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const idx = Math.max(0, Math.min(beats.length - 1, hi));
  const cur = beats[idx];
  const next = beats[idx + 1];
  const bpb = Math.max(1, grid.beats_per_bar);
  const barNumber = cur.bar_number ?? Math.floor(idx / bpb) + 1;
  const barBpm = cur.bpm ? cur.bpm / 100 : grid.bpm;
  const span = next ? Math.max(0.05, next.time - cur.time) : 60 / Math.max(barBpm, 1);
  const progress = Math.max(0, Math.min(1, (timeSec - cur.time) / span));

  return {
    barNumber,
    beatInBar: cur.bar,
    beatIndex: idx,
    barBpm,
    isDownbeat: cur.bar === 1,
    progressInBeat: progress,
  };
}

export function formatTimecode(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00.000";
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  const ms = Math.floor((seconds - Math.floor(seconds)) * 1000);
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}
