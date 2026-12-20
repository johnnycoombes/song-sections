<script lang="ts">
  import { TextButton } from "@patchbayhq/svelte";
  import { onMount } from "svelte";
  import type {
    BatchExportOptions,
    MarkerFormat,
    RekordboxAnlzStatus,
    RekordboxPhraseMood,
    StandaloneExportSnapshot,
  } from "../shared/ipc.js";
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
    onfindrekordbox: (customRoot?: string | null) => Promise<RekordboxAnlzStatus>;
    onchooserekordboxroot: () => Promise<string | null>;
    onwriterekordboxphrases: (mood: RekordboxPhraseMood, customRoot?: string | null) => Promise<void>;
  }

  let {
    trackName,
    snapshot,
    hasStems,
    markersOnly = false,
    busy = false,
    onclose,
    onbatch,
    onsinglemarker,
    onfindrekordbox,
    onchooserekordboxroot,
    onwriterekordboxphrases,
  }: Props = $props();

  // svelte-ignore state_referenced_locally
  let exportMixSlices = $state(!markersOnly);
  // svelte-ignore state_referenced_locally
  let exportFullStems = $state(!markersOnly && hasStems);
  let exportStemSlices = $state(false);
  // svelte-ignore state_referenced_locally
  let keyInNames = $state(snapshot.keyInNames);
  let selectedFormats = $state<Record<MarkerFormat, boolean>>({
    csv: true,
    json: true,
    audacity: true,
    reaper: true,
    cue: false,
    rekordbox: true,
  });

  // Rekordbox 7 PSSI (Phrase Bar) state
  let rbMood = $state<RekordboxPhraseMood>("mid");
  let rbCustomRoot = $state<string | null>(null);
  let rbStatus = $state<RekordboxAnlzStatus | null>(null);
  let rbScanning = $state(false);

  const FORMAT_LABELS: Record<MarkerFormat, { name: string; desc: string }> = {
    rekordbox: {
      name: "Rekordbox 7 XML (.xml)",
      desc: "Memory Cues (all sections), colored Hot Cues A–H, Beatgrid & Key",
    },
    csv: { name: "CSV Spreadsheet (.csv)", desc: "Section labels, timestamps, durations, keys, colors" },
    json: { name: "JSON Data (.json)", desc: "Full sections, BPM, beats, downbeats, keys & stem patterns" },
    audacity: { name: "Audacity Labels (.txt)", desc: "Region label track importable directly into Audacity" },
    reaper: { name: "REAPER Regions (.csv)", desc: "Region/Marker Manager CSV with colors" },
    cue: { name: "CUE Sheet (.cue)", desc: "Standard audio CUE sheet with track indices" },
  };

  const ORDERED_FORMATS: readonly MarkerFormat[] = ["rekordbox", "csv", "json", "audacity", "reaper", "cue"];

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
  const canExportBatch = $derived(
    exportMixSlices || (exportFullStems && hasStems) || (exportStemSlices && hasStems) || activeFormats.length > 0,
  );

  async function scanRekordbox(customRoot: string | null = rbCustomRoot) {
    rbScanning = true;
    try {
      rbStatus = await onfindrekordbox(customRoot);
    } catch {
      rbStatus = null;
    } finally {
      rbScanning = false;
    }
  }

  async function browseRekordboxRoot() {
    if (busy || rbScanning) return;
    const picked = await onchooserekordboxroot();
    if (!picked) return;
    rbCustomRoot = picked;
    await scanRekordbox(picked);
  }

  onMount(() => {
    void scanRekordbox(null);
  });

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
  <div
    class="modal"
    role="dialog"
    aria-modal="true"
    aria-label={markersOnly ? "Export Markers & Rekordbox 7" : "Export Audio, Markers & Rekordbox 7"}
    onclick={(e) => e.stopPropagation()}
  >
    <div class="modal-head">
      <h2>{markersOnly ? "Export Markers & Rekordbox 7" : "Export"} — <span class="track">{trackName}</span></h2>
      <button type="button" class="x" disabled={busy} onclick={onclose} aria-label="Close">×</button>
    </div>

    {#if markersOnly}
      <p class="intro">Save a marker/cue file (including Rekordbox 7 XML) or write Song Structure Phrases directly into Rekordbox 7.</p>
      <div class="marker-grid">
        {#each ORDERED_FORMATS as fmt (fmt)}
          <button type="button" class="marker-card" class:featured={fmt === "rekordbox"} disabled={busy} onclick={() => onsinglemarker(fmt)}>
            <span class="mc-title">{FORMAT_LABELS[fmt].name}</span>
            <span class="mc-desc">{FORMAT_LABELS[fmt].desc}</span>
          </button>
        {/each}
      </div>

      <div class="section rb-box">
        <div class="rb-head">
          <span class="sec-title">Rekordbox 7 Song Structure (Phrase Bar · PSSI)</span>
          {#if rbScanning}
            <span class="rb-pill">Scanning…</span>
          {:else if rbStatus?.found}
            <span class="rb-pill ok">Track Found in Rekordbox</span>
          {:else}
            <span class="rb-pill">Not in Local USBANLZ</span>
          {/if}
        </div>
        <p class="rb-desc">
          Writes native Rekordbox 7 Phrase Bar sections directly into this track’s <code>ANLZ0000.EXT</code> file (aligned to Rekordbox’s beatgrid, with an automatic <code>.bak</code> backup). Close Rekordbox 7 before writing.
        </p>
        <div class="rb-controls">
          <label class="rb-mood">
            <span>Phrase Mood</span>
            <select bind:value={rbMood} disabled={busy}>
              <option value="mid">Mid (Intro / Verse 1–6 / Bridge / Chorus / Outro)</option>
              <option value="high">High / Club (Intro / Up / Down / Chorus / Outro)</option>
            </select>
          </label>
          <div class="rb-actions">
            <TextButton
              labels={{ off: "Browse USBANLZ…", on: "Browse USBANLZ…" }}
              appearance="subtle"
              disabled={busy || rbScanning}
              onValueChange={() => void browseRekordboxRoot()}
            />
            <TextButton
              labels={{ off: busy ? "Writing…" : "Write Phrase Bar…", on: busy ? "Writing…" : "Write Phrase Bar…" }}
              appearance="primary"
              disabled={busy || rbScanning || !rbStatus?.found}
              onValueChange={() => void onwriterekordboxphrases(rbMood, rbCustomRoot)}
            />
          </div>
        </div>
      </div>

      <div class="modal-foot">
        <TextButton labels={{ off: "Cancel", on: "Cancel" }} appearance="subtle" disabled={busy} onValueChange={onclose} />
        <TextButton
          labels={{ off: "Export All Marker Files to Folder…", on: "Export All Marker Files to Folder…" }}
          appearance="primary"
          disabled={busy}
          onValueChange={() => onsinglemarker("all")}
        />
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
        <div class="sec-title">DAW &amp; DJ Marker / Cue Files</div>
        <div class="fmt-list">
          {#each ORDERED_FORMATS as fmt (fmt)}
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

      <div class="section rb-box">
        <div class="rb-head">
          <span class="sec-title">Direct Rekordbox 7 Phrase Bar (PSSI)</span>
          {#if rbScanning}
            <span class="rb-pill">Scanning…</span>
          {:else if rbStatus?.found}
            <span class="rb-pill ok">Track Found in Rekordbox</span>
          {:else}
            <span class="rb-pill">Not in Local USBANLZ</span>
          {/if}
        </div>
        <div class="rb-controls">
          <label class="rb-mood">
            <span>Mood</span>
            <select bind:value={rbMood} disabled={busy}>
              <option value="mid">Mid (Intro / Verse 1–6 / Bridge / Chorus / Outro)</option>
              <option value="high">High / Club (Intro / Up / Down / Chorus / Outro)</option>
            </select>
          </label>
          <div class="rb-actions">
            <TextButton
              labels={{ off: "Browse USBANLZ…", on: "Browse USBANLZ…" }}
              appearance="subtle"
              disabled={busy || rbScanning}
              onValueChange={() => void browseRekordboxRoot()}
            />
            <TextButton
              labels={{ off: "Write Phrases", on: "Write Phrases" }}
              appearance="subtle"
              disabled={busy || rbScanning || !rbStatus?.found}
              onValueChange={() => void onwriterekordboxphrases(rbMood, rbCustomRoot)}
            />
          </div>
        </div>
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
    width: 560px;
    max-width: 100%;
    max-height: calc(100vh - 40px);
    overflow-y: auto;
    background: var(--live-surface);
    border: 1px solid var(--live-frame);
    border-radius: 3px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
    padding: 16px 18px;
    display: flex;
    flex-direction: column;
    gap: 12px;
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
    display: grid;
    grid-template-columns: 1fr 1fr;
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
  .marker-card.featured {
    grid-column: 1 / -1;
    border-color: var(--live-on);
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
  .rb-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .rb-pill {
    font-size: 10px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 2px;
    background: var(--live-control);
    border: 1px solid var(--live-frame);
    color: var(--muted-text-color);
    white-space: nowrap;
  }
  .rb-pill.ok {
    border-color: var(--live-on);
    color: var(--live-fg);
  }
  .rb-desc {
    margin: 0;
    font-size: 11px;
    line-height: 1.4;
    color: var(--muted-text-color);
  }
  .rb-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .rb-mood {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--muted-text-color);
  }
  .rb-mood select {
    background: var(--live-control);
    color: var(--live-fg);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    padding: 3px 6px;
    font: inherit;
    font-size: 11px;
  }
  .rb-actions {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .modal-foot {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 2px;
  }
</style>
