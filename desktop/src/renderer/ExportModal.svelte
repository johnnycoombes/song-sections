<script lang="ts">
  import { TextButton } from "@patchbayhq/svelte";
  import type { BatchExportOptions, MarkerFormat, StandaloneExportSnapshot } from "../shared/ipc.js";
  import { ALL_MARKER_FORMATS } from "../shared/ipc.js";

  interface Props {
    trackName: string;
    snapshot: StandaloneExportSnapshot;
    hasStems: boolean;
    markersOnly?: boolean;
    busy?: boolean;
    onclose: () => void;
    onbatch: (opts: BatchExportOptions) => void;
    onsinglemarker: (format: MarkerFormat | "all") => void;
  }

  let { trackName, snapshot, hasStems, markersOnly = false, busy = false, onclose, onbatch, onsinglemarker }: Props = $props();

  let exportMixSlices = $state(!markersOnly);
  let exportFullStems = $state(!markersOnly && hasStems);
  let exportStemSlices = $state(false);
  let keyInNames = $state(snapshot.keyInNames);
  let selectedFormats = $state<Record<MarkerFormat, boolean>>({
    csv: true,
    json: true,
    audacity: true,
    reaper: true,
    cue: false,
  });

  const FORMAT_LABELS: Record<MarkerFormat, { name: string; desc: string }> = {
    csv: { name: "CSV Spreadsheet (.csv)", desc: "Section labels, timestamps, durations, keys, colors" },
    json: { name: "JSON Data (.json)", desc: "Full sections, BPM, beats, downbeats, keys & stem patterns" },
    audacity: { name: "Audacity Labels (.txt)", desc: "Region label track importable directly into Audacity" },
    reaper: { name: "REAPER Regions (.csv)", desc: "Region/Marker Manager CSV with colors" },
    cue: { name: "CUE Sheet (.cue)", desc: "Standard audio CUE sheet with track indices" },
  };

  const activeFormats = $derived(ALL_MARKER_FORMATS.filter((f) => selectedFormats[f]));
  const mixSliceCount = $derived(
    snapshot.sliceBy && snapshot.sliceBy !== "sections" && snapshot.pieces ? snapshot.pieces.length : snapshot.sections.length,
  );
  const mixSliceLabel = $derived(
    snapshot.sliceBy && snapshot.sliceBy !== "sections"
      ? `Mix slices cut by ${snapshot.sliceBy} patterns (${mixSliceCount} WAVs)`
      : `Mix section slices (${mixSliceCount} WAVs)`,
  );
  const stemSliceTotal = $derived(
    snapshot.stems ? Object.values(snapshot.stems).reduce((acc, arr) => acc + arr.length, 0) : 0,
  );
  const canExportBatch = $derived(exportMixSlices || (exportFullStems && hasStems) || (exportStemSlices && hasStems) || activeFormats.length > 0);

  function submitBatch() {
    if (!canExportBatch || busy) return;
    onbatch({
      snapshot,
      exportMixSlices,
      exportFullStems: hasStems && exportFullStems,
      exportStemSlices: hasStems && exportStemSlices,
      markerFormats: activeFormats,
      keyInNames,
    });
  }

  function onkeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && !busy) {
      e.stopPropagation();
      onclose();
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="backdrop" onclick={() => !busy && onclose()}>
  <div class="modal" role="dialog" aria-modal="true" aria-label={markersOnly ? "Export Markers" : "Export Audio & Markers"} onclick={(e) => e.stopPropagation()}>
    <div class="modal-head">
      <h2>{markersOnly ? "Export Markers" : "Export"} — <span class="track">{trackName}</span></h2>
      <button type="button" class="x" disabled={busy} onclick={onclose} aria-label="Close">×</button>
    </div>

    {#if markersOnly}
      <p class="intro">Save a single marker file or export all formats into a folder.</p>
      <div class="marker-grid">
        {#each ALL_MARKER_FORMATS as fmt (fmt)}
          <button type="button" class="marker-card" disabled={busy} onclick={() => onsinglemarker(fmt)}>
            <span class="mc-title">{FORMAT_LABELS[fmt].name}</span>
            <span class="mc-desc">{FORMAT_LABELS[fmt].desc}</span>
          </button>
        {/each}
      </div>
      <div class="modal-foot">
        <TextButton labels={{ off: "Cancel", on: "Cancel" }} appearance="subtle" disabled={busy} onValueChange={onclose} />
        <TextButton labels={{ off: "Export All Formats to Folder…", on: "Export All Formats to Folder…" }} appearance="primary" disabled={busy} onValueChange={() => onsinglemarker("all")} />
      </div>
    {:else}
      <div class="section">
        <div class="sec-title">Audio WAVs</div>
        <label class="check-row">
          <input type="checkbox" bind:checked={exportMixSlices} disabled={busy} />
          <span>{mixSliceLabel}</span>
        </label>
        <label class="check-row" class:disabled={!hasStems}>
          <input type="checkbox" bind:checked={exportFullStems} disabled={busy || !hasStems} />
          <span>
            Full separated stems (drums, bass, vocals, other — 4 WAVs)
            {#if !hasStems}<em class="hint-inline"> — switch to Structure mode first</em>{/if}
          </span>
        </label>
        <label class="check-row" class:disabled={!hasStems || stemSliceTotal === 0}>
          <input type="checkbox" bind:checked={exportStemSlices} disabled={busy || !hasStems || stemSliceTotal === 0} />
          <span>
            Per-stem pattern slices ({stemSliceTotal} WAVs across drums / bass / vocals / other)
          </span>
        </label>
      </div>

      <div class="section">
        <div class="sec-title">DAW Marker & Region Files</div>
        <div class="fmt-list">
          {#each ALL_MARKER_FORMATS as fmt (fmt)}
            <label class="check-row compact">
              <input type="checkbox" bind:checked={selectedFormats[fmt]} disabled={busy} />
              <span>{FORMAT_LABELS[fmt].name}</span>
            </label>
          {/each}
        </div>
      </div>

      <div class="section">
        <label class="check-row">
          <input type="checkbox" bind:checked={keyInNames} disabled={busy} />
          <span>Include detected musical key in file &amp; marker names (e.g. <code>02 - B - chorus - Dm.wav</code>)</span>
        </label>
      </div>

      <div class="modal-foot">
        <TextButton labels={{ off: "Cancel", on: "Cancel" }} appearance="subtle" disabled={busy} onValueChange={onclose} />
        <TextButton
          labels={{ off: busy ? "Exporting…" : "Choose Folder & Export…", on: busy ? "Exporting…" : "Choose Folder & Export…" }}
          appearance="primary"
          disabled={busy || !canExportBatch}
          onValueChange={submitBatch}
        />
      </div>
    {/if}
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 100;
    background: rgba(0, 0, 0, 0.55);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }
  .modal {
    width: 520px;
    max-width: 100%;
    background: var(--live-surface);
    border: 1px solid var(--live-frame);
    border-radius: 3px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
    padding: 16px 18px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    color: var(--live-fg);
    font-family: var(--control-font);
    font-size: 12px;
  }
  .modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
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
  .intro {
    margin: 0;
    color: var(--muted-text-color);
  }
  .section {
    display: flex;
    flex-direction: column;
    gap: 7px;
    padding: 10px 12px;
    background: var(--live-area);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
  }
  .sec-title {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted-text-color);
    margin-bottom: 2px;
  }
  .check-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    cursor: pointer;
    line-height: 1.35;
  }
  .check-row.disabled {
    opacity: 0.5;
    cursor: default;
  }
  .check-row input {
    margin-top: 2px;
    accent-color: var(--live-on);
  }
  .fmt-list {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px 12px;
  }
  .hint-inline {
    color: var(--muted-text-color);
    font-style: normal;
    font-size: 11px;
  }
  code {
    font-family: ui-monospace, Consolas, monospace;
    font-size: 11px;
    opacity: 0.9;
  }
  .marker-grid {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .marker-card {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    padding: 8px 10px;
    background: var(--live-control);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    color: var(--live-fg);
    text-align: left;
    cursor: pointer;
    font: inherit;
  }
  .marker-card:hover:not(:disabled) {
    border-color: var(--live-on);
  }
  .mc-title {
    font-weight: 600;
  }
  .mc-desc {
    font-size: 11px;
    color: var(--muted-text-color);
  }
  .modal-foot {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 2px;
  }
</style>
