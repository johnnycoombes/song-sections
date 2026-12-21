<script lang="ts">
  import { TextButton } from "@patchbayhq/svelte";
  import { onDestroy, onMount } from "svelte";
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
    type BeatGrid,
    type BeatgridOverride,
    type GridMode,
    type LatticeUnit,
  } from "../shared/beatgrid.js";
  import { AudioMetronomeEngine } from "./metronomeEngine.js";

  interface Props {
    trackName: string;
    audioUrl: string;
    durationSec: number;
    waveform: { min: number[]; max: number[] };
    detectedBpm: number | null;
    detectedBeats?: readonly number[];
    detectedDownbeats?: readonly number[];
    initialOverride?: BeatgridOverride | null;
    busy?: boolean;
    onclose: () => void;
    onapply: (override: BeatgridOverride | null) => Promise<void> | void;
  }

  let {
    trackName,
    audioUrl,
    durationSec,
    waveform,
    detectedBpm,
    detectedBeats,
    detectedDownbeats,
    initialOverride = null,
    busy = false,
    onclose,
    onapply,
  }: Props = $props();

  function createDetectedGrid(): BeatGrid {
    return buildInitialBeatGrid({
      durationSec,
      bpm: detectedBpm,
      beats: detectedBeats,
      downbeats: detectedDownbeats,
    });
  }

  function createStartingGrid(): BeatGrid {
    if (initialOverride) {
      return buildInitialBeatGrid({
        durationSec,
        bpm: initialOverride.bpm,
        beats: initialOverride.beats,
        downbeats: initialOverride.downbeats,
        mode: initialOverride.mode,
        beatsPerBar: initialOverride.beatsPerBar,
        unit: initialOverride.unit,
      });
    }
    return createDetectedGrid();
  }

  // svelte-ignore state_referenced_locally
  const originalGrid = createDetectedGrid();
  // svelte-ignore state_referenced_locally
  let history = $state<BeatGrid[]>([createStartingGrid()]);
  let historyIndex = $state(0);
  const grid = $derived(history[historyIndex]);
  const canUndo = $derived(historyIndex > 0);
  const canRedo = $derived(historyIndex < history.length - 1);
  // svelte-ignore state_referenced_locally
  let dirty = $state(Boolean(initialOverride));

  let bpmInput = $state(grid.bpm.toFixed(2));
  let tapCount = $state(0);
  const tapTimes: number[] = [];

  // Playback & metronome state
  const engine = new AudioMetronomeEngine();
  let playing = $state(false);
  let currentTime = $state(0);
  let metronomeEnabled = $state(true);
  let clickVolume = $state(0.65);
  let musicVolume = $state(0.85);
  let loopEnabled = $state(false);
  let loopRange = $state<[number, number] | null>(null);
  let zoomSec = $state(12); // visible window in seconds

  // Canvas interaction state
  let detailCanvas = $state<HTMLCanvasElement | null>(null);
  let overviewCanvas = $state<HTMLCanvasElement | null>(null);
  let draggingPinBarIdx = $state<number | null>(null);
  let slipDragging = $state(false);
  let slipStartX = 0;
  let slipStartGrid: BeatGrid | null = null;
  let rafId = 0;

  const curBeat = $derived(getBeatAtTime(grid, currentTime));
  const firstBeat = $derived(grid.beats[0]);
  const firstMs = $derived(firstBeat ? Math.floor(firstBeat.us / 1000) : 0);
  const firstFrac = $derived(firstBeat ? firstBeat.us % 1000 : 0);

  $effect(() => {
    bpmInput = grid.bpm.toFixed(2);
    engine.syncBeatCursor(engine.getCurrentTime());
  });

  function pushGrid(next: BeatGrid, markDirty = true) {
    const trimmed = history.slice(0, historyIndex + 1);
    trimmed.push(next);
    if (trimmed.length > 60) trimmed.shift();
    history = trimmed;
    historyIndex = trimmed.length - 1;
    if (markDirty) dirty = true;
    if (loopEnabled) refreshLoopRange(next);
  }

  function replaceCurrentGrid(next: BeatGrid) {
    const copy = [...history];
    copy[historyIndex] = next;
    history = copy;
    dirty = true;
    if (loopEnabled) refreshLoopRange(next);
  }

  function undo() {
    if (!canUndo) return;
    historyIndex--;
    if (loopEnabled) refreshLoopRange(history[historyIndex]);
  }

  function redo() {
    if (!canRedo) return;
    historyIndex++;
    if (loopEnabled) refreshLoopRange(history[historyIndex]);
  }

  function resetToDetected() {
    pushGrid(originalGrid, false);
    dirty = false;
  }

  function togglePlay() {
    if (playing) {
      engine.pause();
      playing = false;
    } else {
      void engine
        .play()
        .then(() => {
          playing = true;
        })
        .catch(() => {
          playing = false;
        });
    }
  }

  function seekTo(sec: number) {
    const clamped = Math.max(0, Math.min(durationSec, sec));
    engine.seek(clamped);
    currentTime = clamped;
  }

  function jumpBeat(delta: number) {
    if (grid.beats.length === 0) return;
    const targetIdx = Math.max(0, Math.min(grid.beats.length - 1, curBeat.beatIndex + delta));
    seekTo(grid.beats[targetIdx].time);
  }

  function jumpBar(delta: number) {
    const markers = getDownbeatTimes(grid);
    if (markers.length === 0) return;
    let curBarIdx = 0;
    for (let i = 0; i < markers.length; i++) {
      if (markers[i] <= currentTime + 0.02) curBarIdx = i;
      else break;
    }
    const targetIdx = Math.max(0, Math.min(markers.length - 1, curBarIdx + delta));
    seekTo(markers[targetIdx]);
  }

  function toggleMetronome() {
    metronomeEnabled = !metronomeEnabled;
    engine.setMetronomeEnabled(metronomeEnabled);
  }

  function refreshLoopRange(targetGrid: BeatGrid = grid) {
    const markers = getDownbeatTimes(targetGrid);
    if (markers.length < 2) {
      loopRange = null;
      engine.setLoopRange(null);
      return;
    }
    let barIdx = 0;
    for (let i = 0; i < markers.length; i++) {
      if (markers[i] <= currentTime + 0.02) barIdx = i;
      else break;
    }
    const start = markers[barIdx];
    const endIdx = Math.min(markers.length - 1, barIdx + 4);
    const end = endIdx > barIdx ? markers[endIdx] : Math.min(durationSec, start + (60 / targetGrid.bpm) * 16);
    loopRange = [start, Math.max(start + 0.5, end)];
    engine.setLoopRange(loopRange);
  }

  function toggleLoop() {
    loopEnabled = !loopEnabled;
    if (loopEnabled) {
      refreshLoopRange();
    } else {
      loopRange = null;
      engine.setLoopRange(null);
    }
  }

  function onClickVolChange(e: Event) {
    clickVolume = Number((e.currentTarget as HTMLInputElement).value);
    engine.setClickVolume(clickVolume);
  }

  function onMusicVolChange(e: Event) {
    musicVolume = Number((e.currentTarget as HTMLInputElement).value);
    engine.setMusicVolume(musicVolume);
  }

  function commitBpmInput() {
    const val = parseFloat(bpmInput);
    if (Number.isFinite(val) && val >= 20 && val <= 300) {
      pushGrid(adjustGridBpm(grid, durationSec, val, currentTime));
    } else {
      bpmInput = grid.bpm.toFixed(2);
    }
  }

  function stepBpm(delta: number) {
    pushGrid(adjustGridBpm(grid, durationSec, grid.bpm + delta, currentTime));
  }

  function handleScale(factor: 0.5 | 2) {
    pushGrid(scaleGridTempo(grid, durationSec, factor));
  }

  function handleTapTempo() {
    const now = performance.now();
    if (tapTimes.length > 0 && now - tapTimes[tapTimes.length - 1] > 2200) {
      tapTimes.length = 0;
    }
    tapTimes.push(now);
    if (tapTimes.length > 8) tapTimes.shift();
    tapCount = tapTimes.length;
    if (tapTimes.length >= 2) {
      let sum = 0;
      for (let i = 1; i < tapTimes.length; i++) sum += tapTimes[i] - tapTimes[i - 1];
      const avgMs = sum / (tapTimes.length - 1);
      const bpm = Number((60_000 / avgMs).toFixed(2));
      if (bpm >= 30 && bpm <= 260) {
        pushGrid(adjustGridBpm(grid, durationSec, bpm, currentTime));
      }
    }
  }

  function handleNudge(deltaMs: number) {
    pushGrid(nudgeGridPhase(grid, durationSec, deltaMs));
  }

  function handleModeChange(mode: GridMode) {
    if (grid.mode === mode) return;
    if (mode === "warp") {
      pushGrid(
        buildBarWarpGrid({
          downbeatTimes: getDownbeatTimes(grid),
          duration: durationSec,
          beats_per_bar: grid.beats_per_bar,
          unit: grid.unit,
          fallbackBpm: grid.bpm,
        }),
      );
    } else {
      pushGrid(
        buildConstantGrid({
          duration: durationSec,
          bpm: grid.bpm,
          phase: grid.phase,
          beats_per_bar: grid.beats_per_bar,
          downbeat_offset: 0,
          unit: grid.unit,
        }),
      );
    }
  }

  function handleUnitChange(unit: LatticeUnit) {
    if (grid.unit === unit) return;
    pushGrid(changeGridUnit(grid, durationSec, unit));
  }

  function handleWarpNearest() {
    pushGrid(warpNearestDownbeatToTime(grid, durationSec, currentTime));
  }

  function handleSetBeat1(snapPhase: boolean) {
    pushGrid(setDownbeatAtTime(grid, durationSec, currentTime, snapPhase));
  }

  function handleCycleBar(delta: number) {
    pushGrid(cycleBarPhase(grid, durationSec, delta));
  }

  async function applyAndClose() {
    if (busy) return;
    engine.pause();
    playing = false;
    await onapply(dirty ? beatGridToOverride(grid) : null);
  }

  // --- Canvas Rendering ---
  function getDetailWindow(): { winStart: number; winEnd: number } {
    const half = zoomSec / 2;
    let winStart = currentTime - half;
    let winEnd = currentTime + half;
    if (winStart < 0) {
      winStart = 0;
      winEnd = Math.min(durationSec, zoomSec);
    } else if (winEnd > durationSec) {
      winEnd = durationSec;
      winStart = Math.max(0, durationSec - zoomSec);
    }
    return { winStart, winEnd: Math.max(winStart + 0.1, winEnd) };
  }

  function drawDetailCanvas() {
    const canvas = detailCanvas;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    const width = rect.width;
    const height = rect.height;
    const rulerH = 22;
    const waveTop = rulerH;
    const waveH = height - rulerH;
    const midY = waveTop + waveH / 2;

    // Background
    ctx.fillStyle = "#181a1f";
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = "#20232b";
    ctx.fillRect(0, 0, width, rulerH);

    const { winStart, winEnd } = getDetailWindow();
    const span = winEnd - winStart;
    const timeToX = (t: number) => ((t - winStart) / span) * width;

    // 4-bar loop highlight
    if (loopRange) {
      const lx0 = Math.max(0, timeToX(loopRange[0]));
      const lx1 = Math.min(width, timeToX(loopRange[1]));
      if (lx1 > lx0) {
        ctx.fillStyle = "rgba(92, 156, 230, 0.14)";
        ctx.fillRect(lx0, waveTop, lx1 - lx0, waveH);
      }
    }

    // Center zero line
    ctx.strokeStyle = "rgba(255,255,255,0.08)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(width, midY);
    ctx.stroke();

    // Waveform peaks
    const bins = Math.min(waveform.min.length, waveform.max.length);
    if (bins > 0 && durationSec > 0) {
      ctx.fillStyle = "#5c9ce6";
      const pxStep = 1;
      for (let x = 0; x < width; x += pxStep) {
        const t0 = winStart + (x / width) * span;
        const t1 = winStart + ((x + pxStep) / width) * span;
        const b0 = Math.max(0, Math.min(bins - 1, Math.floor((t0 / durationSec) * bins)));
        const b1 = Math.max(b0, Math.min(bins - 1, Math.ceil((t1 / durationSec) * bins)));
        let lo = 0;
        let hi = 0;
        for (let b = b0; b <= b1; b++) {
          if (waveform.min[b] < lo) lo = waveform.min[b];
          if (waveform.max[b] > hi) hi = waveform.max[b];
        }
        const yTop = midY - Math.min(1, hi) * (waveH * 0.44);
        const yBot = midY - Math.max(-1, lo) * (waveH * 0.44);
        ctx.fillRect(x, yTop, pxStep, Math.max(1, yBot - yTop));
      }
    }

    // Beatgrid lines & top-ruler Warp Marker pins
    ctx.font = "600 10px ui-monospace, Consolas, monospace";
    for (const beat of grid.beats) {
      if (beat.time < winStart - 0.1 || beat.time > winEnd + 0.1) continue;
      const x = timeToX(beat.time);
      if (beat.bar === 1) {
        const isDragged = draggingPinBarIdx === beat.bar_number - 1;
        ctx.strokeStyle = isDragged ? "#fde047" : "#f59e0b";
        ctx.lineWidth = isDragged ? 2 : 1.5;
        ctx.beginPath();
        ctx.moveTo(x, rulerH);
        ctx.lineTo(x, height);
        ctx.stroke();

        // Diamond warp marker pin in top ruler
        ctx.fillStyle = isDragged ? "#fde047" : "#f59e0b";
        ctx.beginPath();
        ctx.moveTo(x, 4);
        ctx.lineTo(x + 5, 11);
        ctx.lineTo(x, 18);
        ctx.lineTo(x - 5, 11);
        ctx.closePath();
        ctx.fill();

        // Bar number label
        ctx.fillStyle = "#e5e7eb";
        ctx.fillText(String(beat.bar_number), x + 7, 15);
      } else {
        ctx.strokeStyle = "rgba(255, 255, 255, 0.24)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, rulerH + 4);
        ctx.lineTo(x, height);
        ctx.stroke();
      }
    }

    // Playhead
    const px = timeToX(currentTime);
    if (px >= 0 && px <= width) {
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, height);
      ctx.stroke();
    }

    ctx.restore();
  }

  function drawOverviewCanvas() {
    const canvas = overviewCanvas;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    const width = rect.width;
    const height = rect.height;
    const midY = height / 2;

    ctx.fillStyle = "#14161a";
    ctx.fillRect(0, 0, width, height);

    const bins = Math.min(waveform.min.length, waveform.max.length);
    if (bins > 0) {
      ctx.fillStyle = "rgba(92, 156, 230, 0.65)";
      for (let x = 0; x < width; x++) {
        const b = Math.min(bins - 1, Math.floor((x / width) * bins));
        const yTop = midY - Math.min(1, waveform.max[b]) * (height * 0.45);
        const yBot = midY - Math.max(-1, waveform.min[b]) * (height * 0.45);
        ctx.fillRect(x, yTop, 1, Math.max(1, yBot - yTop));
      }
    }

    if (durationSec > 0) {
      const { winStart, winEnd } = getDetailWindow();
      const vx0 = (winStart / durationSec) * width;
      const vx1 = (winEnd / durationSec) * width;
      ctx.fillStyle = "rgba(255, 255, 255, 0.1)";
      ctx.fillRect(vx0, 0, Math.max(4, vx1 - vx0), height);
      ctx.strokeStyle = "rgba(255, 255, 255, 0.35)";
      ctx.strokeRect(vx0, 0.5, Math.max(4, vx1 - vx0), height - 1);

      const px = (currentTime / durationSec) * width;
      ctx.strokeStyle = "#f59e0b";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, height);
      ctx.stroke();
    }

    ctx.restore();
  }

  // --- Pointer Interactions ---
  function onDetailPointerDown(e: PointerEvent) {
    const canvas = detailCanvas;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const { winStart, winEnd } = getDetailWindow();
    const span = winEnd - winStart;
    const clickTime = winStart + (x / rect.width) * span;

    // 1. Check top ruler bar warp pin drag
    if (y <= 24) {
      const markers = getDownbeatTimes(grid);
      let bestIdx = -1;
      let bestPx = 12;
      for (let i = 0; i < markers.length; i++) {
        const mx = ((markers[i] - winStart) / span) * rect.width;
        const d = Math.abs(mx - x);
        if (d < bestPx) {
          bestPx = d;
          bestIdx = i;
        }
      }
      if (bestIdx >= 0) {
        draggingPinBarIdx = bestIdx;
        pushGrid(grid, true); // snapshot before live drag
        canvas.setPointerCapture(e.pointerId);
        return;
      }
    }

    // 2. Shift + Drag to slip entire grid live
    if (e.shiftKey) {
      slipDragging = true;
      slipStartX = x;
      slipStartGrid = grid;
      pushGrid(grid, true);
      canvas.setPointerCapture(e.pointerId);
      return;
    }

    // 3. Normal click -> seek
    seekTo(clickTime);
  }

  function onDetailPointerMove(e: PointerEvent) {
    const canvas = detailCanvas;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const { winStart, winEnd } = getDetailWindow();
    const span = winEnd - winStart;

    if (draggingPinBarIdx !== null) {
      const newTime = winStart + (x / rect.width) * span;
      replaceCurrentGrid(moveWarpMarker(grid, durationSec, draggingPinBarIdx, newTime));
      return;
    }

    if (slipDragging && slipStartGrid) {
      const dx = x - slipStartX;
      const deltaMs = (dx / rect.width) * span * 1000;
      replaceCurrentGrid(nudgeGridPhase(slipStartGrid, durationSec, deltaMs));
    }
  }

  function onDetailPointerUp(e: PointerEvent) {
    const canvas = detailCanvas;
    if (draggingPinBarIdx !== null || slipDragging) {
      draggingPinBarIdx = null;
      slipDragging = false;
      slipStartGrid = null;
      if (canvas?.hasPointerCapture(e.pointerId)) {
        canvas.releasePointerCapture(e.pointerId);
      }
    }
  }

  function onOverviewPointerDown(e: PointerEvent) {
    const canvas = overviewCanvas;
    if (!canvas || durationSec <= 0) return;
    const rect = canvas.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    seekTo(frac * durationSec);
  }

  function onWheelZoom(e: WheelEvent) {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const factor = e.deltaY > 0 ? 1.2 : 0.82;
    zoomSec = Math.max(2, Math.min(Math.max(12, durationSec), zoomSec * factor));
  }

  function onkeydown(e: KeyboardEvent) {
    const target = e.target as HTMLElement | null;
    const inInput = target && (target.tagName === "INPUT" || target.tagName === "SELECT" || target.tagName === "TEXTAREA");

    if (e.key === "Escape" && !busy) {
      e.stopPropagation();
      onclose();
      return;
    }
    if (inInput) return;

    if (e.code === "Space") {
      e.preventDefault();
      e.stopPropagation();
      togglePlay();
    } else if (e.key === "m" || e.key === "M") {
      e.preventDefault();
      toggleMetronome();
    } else if (e.key === "l" || e.key === "L") {
      e.preventDefault();
      toggleLoop();
    } else if (e.key === "w" || e.key === "W") {
      e.preventDefault();
      handleWarpNearest();
    } else if (e.key === "Home") {
      e.preventDefault();
      seekTo(grid.beats[0]?.time ?? 0);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
      e.preventDefault();
      redo();
    } else if (e.altKey && e.key === "ArrowLeft") {
      e.preventDefault();
      handleNudge(-10);
    } else if (e.altKey && e.key === "ArrowRight") {
      e.preventDefault();
      handleNudge(10);
    } else if (e.shiftKey && e.key === "ArrowLeft") {
      e.preventDefault();
      jumpBar(-1);
    } else if (e.shiftKey && e.key === "ArrowRight") {
      e.preventDefault();
      jumpBar(1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      jumpBeat(-1);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      jumpBeat(1);
    }
  }

  onMount(() => {
    engine.setBeatsProvider(() => grid.beats);
    engine.setMetronomeEnabled(metronomeEnabled);
    engine.setClickVolume(clickVolume);
    engine.setMusicVolume(musicVolume);
    engine.loadTrack(audioUrl);
    const unsubEnded = engine.onEnded(() => {
      playing = false;
    });

    const tick = () => {
      if (engine.isPlaying()) {
        currentTime = engine.getCurrentTime();
      }
      drawDetailCanvas();
      drawOverviewCanvas();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

    return () => {
      unsubEnded();
    };
  });

  onDestroy(() => {
    if (rafId) cancelAnimationFrame(rafId);
    engine.dispose();
  });
</script>

<svelte:window onkeydowncapture={onkeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="backdrop" onclick={() => !busy && onclose()}>
  <div class="modal" role="dialog" aria-modal="true" aria-label="Beatgrid Editor & Metronome" onclick={(e) => e.stopPropagation()}>
    <div class="modal-head">
      <div class="head-left">
        <h2>Beatgrid Editor &amp; Metronome — <span class="track">{trackName}</span></h2>
        {#if dirty}
          <span class="pill edited">Edited</span>
        {/if}
      </div>
      <button type="button" class="x" disabled={busy} onclick={onclose} aria-label="Close">×</button>
    </div>

    <!-- Transport & Metronome Bar -->
    <div class="transport-bar">
      <div class="t-group">
        <button type="button" class="t-btn primary" onclick={togglePlay} title="Play / Pause (Space)">
          {playing ? "Pause" : "Play"}
        </button>
        <button type="button" class="t-btn" onclick={() => jumpBar(-1)} title="Previous Bar (Shift+←)">⏮ Bar</button>
        <button type="button" class="t-btn" onclick={() => jumpBeat(-1)} title="Previous Beat (←)">◀</button>
        <button type="button" class="t-btn" onclick={() => jumpBeat(1)} title="Next Beat (→)">▶</button>
        <button type="button" class="t-btn" onclick={() => jumpBar(1)} title="Next Bar (Shift+→)">Bar ⏭</button>
        <button type="button" class="t-btn" onclick={() => seekTo(grid.beats[0]?.time ?? 0)} title="Jump to Bar 1.1 (Home)">1.1</button>
      </div>

      <div class="readout">
        <span class="r-bar" class:downbeat={curBeat.isDownbeat}>Bar {curBeat.barNumber}.{curBeat.beatInBar}</span>
        <span class="r-bpm">{curBeat.barBpm.toFixed(2)} BPM</span>
        <span class="r-time">{formatTimecode(currentTime)}</span>
      </div>

      <div class="t-group">
        <button type="button" class="t-btn" class:active={metronomeEnabled} onclick={toggleMetronome} title="Toggle Metronome Click (M)">
          Click {metronomeEnabled ? "ON" : "OFF"}
        </button>
        <button type="button" class="t-btn" class:active={loopEnabled} onclick={toggleLoop} title="Toggle 4-Bar Audition Loop (L)">
          4-Bar Loop
        </button>
      </div>
    </div>

    <!-- Volume & Zoom strip -->
    <div class="mix-strip">
      <label class="slider-item">
        <span>Click</span>
        <input type="range" min="0" max="1" step="0.02" value={clickVolume} oninput={onClickVolChange} />
      </label>
      <label class="slider-item">
        <span>Track</span>
        <input type="range" min="0" max="1" step="0.02" value={musicVolume} oninput={onMusicVolChange} />
      </label>
      <label class="slider-item">
        <span>Zoom ({zoomSec.toFixed(0)}s)</span>
        <input type="range" min="2" max={Math.max(16, Math.min(60, Math.ceil(durationSec)))} step="1" bind:value={zoomSec} />
      </label>
      <span class="hint">Drag amber bar pins to warp · Shift+Drag waveform to slip</span>
    </div>

    <!-- Interactive Waveform + Beatgrid Canvas -->
    <div class="wave-wrap" onwheel={onWheelZoom}>
      <canvas
        bind:this={detailCanvas}
        class="detail-canvas"
        onpointerdown={onDetailPointerDown}
        onpointermove={onDetailPointerMove}
        onpointerup={onDetailPointerUp}
        onpointercancel={onDetailPointerUp}
      ></canvas>
      <canvas bind:this={overviewCanvas} class="overview-canvas" onpointerdown={onOverviewPointerDown}></canvas>
    </div>

    <!-- Grid Controls -->
    <div class="controls-grid">
      <!-- Tempo & Mode -->
      <div class="card">
        <div class="card-head">
          <span class="card-title">Tempo &amp; Bar-Warp</span>
          <div class="seg">
            <button type="button" class:active={grid.mode === "warp"} onclick={() => handleModeChange("warp")}>Bar-Warp</button>
            <button type="button" class:active={grid.mode === "constant"} onclick={() => handleModeChange("constant")}>Constant</button>
          </div>
        </div>
        <div class="bpm-line">
          <input
            type="number"
            class="bpm-input"
            step="0.01"
            min="20"
            max="300"
            bind:value={bpmInput}
            onblur={commitBpmInput}
            onkeydown={(e) => e.key === "Enter" && commitBpmInput()}
          />
          <button type="button" class="c-btn" onclick={() => handleScale(0.5)} title="Halve BPM">½×</button>
          <button type="button" class="c-btn" onclick={() => handleScale(2)} title="Double BPM">2×</button>
          <button type="button" class="c-btn" onclick={handleTapTempo} title="Tap repeatedly to set BPM">
            Tap{tapCount > 1 ? ` (${tapCount})` : ""}
          </button>
        </div>
        <div class="btn-row">
          <button type="button" class="c-btn" onclick={() => stepBpm(-1)}>-1</button>
          <button type="button" class="c-btn" onclick={() => stepBpm(-0.1)}>-0.1</button>
          <button type="button" class="c-btn" onclick={() => stepBpm(-0.01)}>-0.01</button>
          <button type="button" class="c-btn" onclick={() => stepBpm(0.01)}>+0.01</button>
          <button type="button" class="c-btn" onclick={() => stepBpm(0.1)}>+0.1</button>
          <button type="button" class="c-btn" onclick={() => stepBpm(1)}>+1</button>
        </div>
      </div>

      <!-- Phase & Downbeat Alignment -->
      <div class="card">
        <div class="card-head">
          <span class="card-title">Phase &amp; Downbeat</span>
          <span class="meta-sm">First: {firstMs}ms (+{firstFrac}µs)</span>
        </div>
        <div class="btn-row">
          <button type="button" class="c-btn" onclick={() => handleNudge(-10)} title="Slip grid -10ms (Alt+←)">-10ms</button>
          <button type="button" class="c-btn" onclick={() => handleNudge(-1)}>-1ms</button>
          <button type="button" class="c-btn" onclick={() => handleNudge(1)}>+1ms</button>
          <button type="button" class="c-btn" onclick={() => handleNudge(10)} title="Slip grid +10ms (Alt+→)">+10ms</button>
        </div>
        <div class="btn-row">
          <button type="button" class="c-btn accent" onclick={handleWarpNearest} title="Warp nearest bar downbeat to playhead (W)">
            Warp Bar (W)
          </button>
          <button type="button" class="c-btn" onclick={() => handleSetBeat1(true)} title="Snap Beat 1 downbeat to playhead">
            Set 1 Here
          </button>
          <button type="button" class="c-btn" onclick={() => handleCycleBar(-1)} title="Shift bar numbering -1 beat">◀ Bar</button>
          <button type="button" class="c-btn" onclick={() => handleCycleBar(1)} title="Shift bar numbering +1 beat">Bar ▶</button>
        </div>
      </div>

      <!-- Lattice & History -->
      <div class="card">
        <div class="card-head">
          <span class="card-title">Grid Info &amp; History</span>
          <span class="meta-sm">{grid.warp_markers.length} bars · {grid.count} beats</span>
        </div>
        <div class="btn-row">
          <span class="meta-sm">Lattice:</span>
          <div class="seg">
            <button type="button" class:active={grid.unit === 44100} onclick={() => handleUnitChange(44100)}>44.1 kHz</button>
            <button type="button" class:active={grid.unit === 11025} onclick={() => handleUnitChange(11025)}>11.025 kHz</button>
          </div>
        </div>
        <div class="btn-row">
          <button type="button" class="c-btn" disabled={!canUndo} onclick={undo} title="Undo (Ctrl+Z)">Undo</button>
          <button type="button" class="c-btn" disabled={!canRedo} onclick={redo} title="Redo (Ctrl+Y)">Redo</button>
          <button type="button" class="c-btn" disabled={!dirty} onclick={resetToDetected} title="Revert to auto-detected beatgrid">
            Reset
          </button>
        </div>
      </div>
    </div>

    <div class="modal-foot">
      <span class="foot-note">Applied beatgrid updates snapping, Ableton <code>.als</code> warp markers, and Rekordbox exports.</span>
      <div class="foot-actions">
        <TextButton labels={{ off: "Cancel", on: "Cancel" }} appearance="subtle" disabled={busy} onValueChange={onclose} />
        <TextButton
          labels={{ off: busy ? "Applying…" : "Apply Beatgrid", on: busy ? "Applying…" : "Apply Beatgrid" }}
          appearance="primary"
          disabled={busy}
          onValueChange={() => void applyAndClose()}
        />
      </div>
    </div>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 110;
    background: rgba(0, 0, 0, 0.62);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 18px;
  }
  .modal {
    width: 920px;
    max-width: 100%;
    max-height: calc(100vh - 36px);
    overflow-y: auto;
    background: var(--live-surface);
    border: 1px solid var(--live-frame);
    border-radius: 3px;
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.5);
    padding: 14px 16px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    color: var(--live-fg);
    font-family: var(--control-font);
    font-size: 12px;
  }
  .modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .head-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  h2 {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .track {
    font-weight: 400;
    color: var(--muted-text-color);
  }
  .pill.edited {
    font-size: 10px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 2px;
    background: rgba(245, 158, 11, 0.18);
    border: 1px solid #f59e0b;
    color: #fbbf24;
  }
  .x {
    background: none;
    border: 1px solid var(--live-frame);
    color: var(--live-fg);
    width: 24px;
    height: 24px;
    border-radius: 2px;
    font-size: 16px;
    line-height: 1;
    cursor: pointer;
  }
  .x:hover {
    background: var(--live-control);
  }
  .transport-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding: 8px 10px;
    background: var(--live-area);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
  }
  .t-group {
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .t-btn,
  .c-btn {
    background: var(--live-control);
    border: 1px solid var(--live-frame);
    color: var(--live-fg);
    border-radius: 2px;
    padding: 4px 8px;
    font: inherit;
    font-size: 11px;
    cursor: pointer;
    white-space: nowrap;
  }
  .t-btn:hover:not(:disabled),
  .c-btn:hover:not(:disabled) {
    border-color: var(--live-on);
  }
  .t-btn.primary,
  .t-btn.active,
  .c-btn.accent {
    background: var(--live-on);
    border-color: var(--live-on);
    color: #111;
    font-weight: 600;
  }
  .t-btn:disabled,
  .c-btn:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .readout {
    display: flex;
    align-items: center;
    gap: 12px;
    font-family: ui-monospace, Consolas, monospace;
    font-size: 12px;
  }
  .r-bar {
    font-weight: 700;
    color: var(--live-fg);
  }
  .r-bar.downbeat {
    color: #fbbf24;
  }
  .r-bpm {
    color: #7cc4fa;
    font-weight: 600;
  }
  .r-time {
    color: var(--muted-text-color);
  }
  .mix-strip {
    display: flex;
    align-items: center;
    gap: 14px;
    flex-wrap: wrap;
    font-size: 11px;
    color: var(--muted-text-color);
  }
  .slider-item {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .slider-item input[type="range"] {
    width: 82px;
    accent-color: var(--live-on);
  }
  .hint {
    margin-left: auto;
    font-size: 11px;
    opacity: 0.8;
  }
  .wave-wrap {
    display: flex;
    flex-direction: column;
    gap: 4px;
    background: #14161a;
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    overflow: hidden;
  }
  .detail-canvas {
    width: 100%;
    height: 156px;
    display: block;
    cursor: crosshair;
  }
  .overview-canvas {
    width: 100%;
    height: 30px;
    display: block;
    cursor: pointer;
    border-top: 1px solid var(--live-frame);
  }
  .controls-grid {
    display: grid;
    grid-template-columns: 1.2fr 1.2fr 0.9fr;
    gap: 8px;
  }
  .card {
    display: flex;
    flex-direction: column;
    gap: 7px;
    padding: 9px 10px;
    background: var(--live-area);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .card-title {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted-text-color);
  }
  .meta-sm {
    font-size: 11px;
    color: var(--muted-text-color);
    font-family: ui-monospace, Consolas, monospace;
  }
  .seg {
    display: inline-flex;
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    overflow: hidden;
  }
  .seg button {
    background: var(--live-control);
    border: none;
    color: var(--muted-text-color);
    padding: 2px 7px;
    font: inherit;
    font-size: 10px;
    cursor: pointer;
  }
  .seg button.active {
    background: var(--live-on);
    color: #111;
    font-weight: 600;
  }
  .bpm-line {
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .bpm-input {
    width: 82px;
    background: var(--live-control);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    color: var(--live-fg);
    padding: 4px 6px;
    font-family: ui-monospace, Consolas, monospace;
    font-size: 12px;
  }
  .btn-row {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
  }
  .modal-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding-top: 2px;
  }
  .foot-note {
    font-size: 11px;
    color: var(--muted-text-color);
  }
  .foot-note code {
    font-family: ui-monospace, Consolas, monospace;
  }
  .foot-actions {
    display: flex;
    gap: 8px;
  }
</style>
