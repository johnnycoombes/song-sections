<script lang="ts">
  import { TextButton } from "@patchbayhq/svelte";
  import { onMount } from "svelte";
  import type {
    AbletonExportOptions,
    AbletonLayout,
    AbletonVersion,
    BatchExportOptions,
    MarkerFormat,
    RekordboxAnlzStatus,
    RekordboxPhraseMood,
    RekordboxPhrasePreviewItem,
    StandaloneExportSnapshot,
  } from "../shared/ipc.js";
  import { ALL_MARKER_FORMATS } from "../shared/ipc.js";

  interface Props {
    trackName: string;
    snapshot: StandaloneExportSnapshot;
    hasStems: boolean;
    markersOnly?: boolean;
    abletonOnly?: boolean;
    busy?: boolean;
    onclose: () => void;
    onbatch: (opts: BatchExportOptions) => void;
    onexportableton: (opts: AbletonExportOptions) => void;
    onsinglemarker: (format: MarkerFormat | "all") => void;
    onfindrekordbox: (mood: RekordboxPhraseMood, customRoot?: string | null) => Promise<RekordboxAnlzStatus>;
    onchooserekordboxroot: () => Promise<string | null>;
    onwriterekordboxphrases: (mood: RekordboxPhraseMood, customRoot?: string | null) => Promise<void>;
  }

  let {
    trackName,
    snapshot,
    hasStems,
    markersOnly = false,
    abletonOnly = false,
    busy = false,
    onclose,
    onbatch,
    onexportableton,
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

  // Ableton Live Set (.als) export state
  let abletonLayout = $state<AbletonLayout>("both");
  let abletonVersion = $state<AbletonVersion>("live12");
  let abletonIncludeMix = $state(true);
  // svelte-ignore state_referenced_locally
  let abletonIncludeStems = $state(hasStems);

  // Rekordbox 7 PSSI (Phrase Bar) strictly read-only inspection state until user commits
  let rbMood = $state<RekordboxPhraseMood>("mid");
  let rbCustomRoot = $state<string | null>(null);
  let rbStatus = $state<RekordboxAnlzStatus | null>(null);
  let rbScanning = $state(false);
  let rbConfirmCommit = $state(false);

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
  const abletonTrackCount = $derived((abletonIncludeMix ? 1 : 0) + (abletonIncludeStems && hasStems ? 4 : 0));
  const canExportAbleton = $derived(abletonTrackCount > 0 && snapshot.sections.length > 0);

  function fmtTime(sec: number): string {
    const s = Math.max(0, Math.round(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r.toString().padStart(2, "0")}`;
  }

  function summarizePhrases(items: readonly RekordboxPhrasePreviewItem[], maxShown = 6): string {
    if (items.length === 0) return "None";
    const shown = items.slice(0, maxShown).map((p) => `${p.label} (${fmtTime(p.timeSec)})`);
    const extra = items.length > maxShown ? ` +${items.length - maxShown} more` : "";
    return `${shown.join(" · ")}${extra}`;
  }

  function shortAnlzPath(fullPath: string): string {
    const parts = fullPath.replace(/\\/g, "/").split("/");
    return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : fullPath;
  }

  function sourceLabel(src: RekordboxAnlzStatus["librarySource"]): string {
    if (src === "options.json") return "options.json";
    if (src === "rekordbox3.settings") return "rekordbox3.settings";
    if (src === "custom") return "custom folder";
    if (src === "default") return "default folder";
    return "not detected";
  }

  async function scanRekordbox(mood: RekordboxPhraseMood = rbMood, customRoot: string | null = rbCustomRoot) {
    rbScanning = true;
    rbConfirmCommit = false;
    try {
      rbStatus = await onfindrekordbox(mood, customRoot);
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
    await scanRekordbox(rbMood, picked);
  }

  function onMoodChange() {
    void scanRekordbox(rbMood, rbCustomRoot);
  }

  async function confirmCommitPhrases() {
    if (busy || rbScanning || !rbStatus?.found) return;
    await onwriterekordboxphrases(rbMood, rbCustomRoot);
  }

  onMount(() => {
    if (!abletonOnly) {
      void scanRekordbox(rbMood, null);
    }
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

  function submitAbleton() {
    if (!canExportAbleton || busy) return;
    onexportableton({
      snapshot,
      layout: abletonLayout,
      includeMix: abletonIncludeMix,
      includeStems: hasStems && abletonIncludeStems,
      liveVersion: abletonVersion,
      keyInNames,
    });
  }

  function onkeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && !busy) {
      e.stopPropagation();
      if (rbConfirmCommit) {
        rbConfirmCommit = false;
        return;
      }
      onclose();
    }
  }
</script>

<svelte:window onkeydowncapture={onkeydown} />

{#snippet rekordboxPanel()}
  <div class="section rb-box">
    <div class="rb-head">
      <span class="sec-title">Rekordbox 7 Song Structure (Phrase Bar · PSSI)</span>
      <div class="rb-badges">
        <span class="rb-pill ro" title="Inspection is strictly read-only until you confirm commit">
          {rbStatus?.engine === "rbox-masterdb" ? "master.db · Read-Only" : "Read-Only"}
        </span>
        {#if rbScanning}
          <span class="rb-pill">Scanning…</span>
        {:else if rbStatus?.found}
          <span class="rb-pill ok">Track Matched</span>
        {:else if rbStatus?.libraryFound}
          <span class="rb-pill warn">{rbStatus.trackTitle ? "Not Analyzed in RB" : "DB Found · Track Missing"}</span>
        {:else}
          <span class="rb-pill warn">DB Not Found</span>
        {/if}
      </div>
    </div>

    {#if rbStatus?.rekordboxRunning}
      <div class="rb-running-warn">
        <strong>Rekordbox 7 is currently running.</strong> Close Rekordbox 7 and click <strong>Refresh</strong> before committing Phrase Bar changes.
      </div>
    {/if}

    {#if rbStatus}
      <div class="rb-meta">
        {#if rbStatus.libraryFound}
          <div class="rb-line" title={rbStatus.searchedDir}>
            <span class="rb-k">
              {rbStatus.engine === "rbox-masterdb" ? "Database" : "Library"} ({sourceLabel(rbStatus.librarySource)}):
            </span>
            <code class="rb-path">{rbStatus.searchedDir}</code>
            <span class="rb-dim">
              ({rbStatus.scannedTracks} {rbStatus.engine === "rbox-masterdb" ? "tracks in master.db" : "tracks scanned"})
            </span>
          </div>
        {:else}
          <div class="rb-line" title={rbStatus.searchedDirs.join("\n")}>
            <span class="rb-k">Rekordbox 7 library not available.</span>
            {#if rbStatus.searchedDir}
              <span class="rb-dim">Checked <code>{rbStatus.searchedDir}</code></span>
            {/if}
          </div>
          <p class="rb-desc">
            Click <strong>Browse Folder…</strong> to pick your Rekordbox database folder (e.g. <code>PIONEER\Master</code>, <code>rekordbox</code>, or <code>USBANLZ</code>).
          </p>
        {/if}

        {#if rbStatus.found && rbStatus.extPath}
          <div class="rb-preview">
            {#if rbStatus.trackTitle}
              <div class="rb-line">
                <span class="rb-k">Rekordbox Track:</span>
                <span>{rbStatus.trackTitle}</span>
              </div>
            {/if}
            <div class="rb-line" title={rbStatus.extPath}>
              <span class="rb-k">ANLZ file:</span>
              <code>{shortAnlzPath(rbStatus.extPath)}</code>
              <span class="rb-dim">
                ({rbStatus.matchType === "masterdb-path"
                  ? "master.db exact match"
                  : rbStatus.matchType === "filename"
                    ? "filename match"
                    : "exact path match"}{#if rbStatus.duplicateCandidates > 1}, disambiguated from {rbStatus.duplicateCandidates} same-named tracks{/if})
              </span>
            </div>
            <div class="rb-line">
              <span class="rb-k">Beatgrid:</span>
              <span>
                {#if rbStatus.hasRekordboxGrid}
                  Rekordbox PQTZ ({rbStatus.rekordboxBeatCount} beats{#if rbStatus.rekordboxBpm} @ {rbStatus.rekordboxBpm.toFixed(1)} BPM{/if})
                {:else}
                  Song Sections detected beats (no companion .DAT grid found)
                {/if}
              </span>
            </div>
            <div class="rb-line">
              <span class="rb-k">Existing ({rbStatus.existingPhrases.length}):</span>
              <span class="rb-dim">{summarizePhrases(rbStatus.existingPhrases)}</span>
            </div>
            <div class="rb-line">
              <span class="rb-k">Planned ({rbStatus.plannedPhrases.length}):</span>
              <span>{summarizePhrases(rbStatus.plannedPhrases)}</span>
            </div>
          </div>
        {:else if rbStatus.libraryFound}
          <p class="rb-desc">
            {#if rbStatus.trackTitle}
              Found <strong>{rbStatus.trackTitle}</strong> in <code>master.db</code>, but its <code>ANLZ0000.EXT</code> file does not exist yet. Run Track Analysis in Rekordbox 7 first.
            {:else}
              This audio file wasn’t found among the {rbStatus.scannedTracks} tracks in Rekordbox. Import and analyze it in Rekordbox 7 first, or browse to a different library/USB drive.
            {/if}
          </p>
        {/if}
      </div>
    {:else if !rbScanning}
      <p class="rb-desc">
        Inspects your local Rekordbox 7 library strictly read-only and previews Phrase Bar updates before writing anything to disk.
      </p>
    {/if}

    <div class="rb-controls">
      <label class="rb-mood">
        <span>Phrase Mood</span>
        <select bind:value={rbMood} onchange={onMoodChange} disabled={busy || rbScanning}>
          <option value="mid">Mid (Intro / Verse 1–6 / Bridge / Chorus / Outro)</option>
          <option value="high">High / Club (Intro / Up / Down / Chorus / Outro)</option>
        </select>
      </label>
      <div class="rb-actions">
        <TextButton
          labels={{ off: "Refresh", on: "Refresh" }}
          appearance="subtle"
          disabled={busy || rbScanning}
          onValueChange={() => void scanRekordbox(rbMood, rbCustomRoot)}
        />
        <TextButton
          labels={{ off: "Browse Folder…", on: "Browse Folder…" }}
          appearance="subtle"
          disabled={busy || rbScanning}
          onValueChange={() => void browseRekordboxRoot()}
        />
        {#if !rbConfirmCommit}
          <TextButton
            labels={{ off: "Commit Phrases…", on: "Commit Phrases…" }}
            appearance={markersOnly ? "primary" : "subtle"}
            disabled={busy || rbScanning || !rbStatus?.found || Boolean(rbStatus?.rekordboxRunning)}
            onValueChange={() => (rbConfirmCommit = true)}
          />
        {/if}
      </div>
    </div>

    {#if rbConfirmCommit && rbStatus?.found && rbStatus.extPath}
      <div class="rb-confirm">
        <p class="rb-confirm-text">
          <strong>Confirm write to Rekordbox 7:</strong> Commit {rbStatus.plannedPhrases.length} {rbMood === "high" ? "High" : "Mid"} phrases to
          <code>{shortAnlzPath(rbStatus.extPath)}</code>? A <code>.bak</code> backup is saved first.
        </p>
        <div class="rb-confirm-actions">
          <TextButton
            labels={{ off: "Cancel", on: "Cancel" }}
            appearance="subtle"
            disabled={busy}
            onValueChange={() => (rbConfirmCommit = false)}
          />
          <TextButton
            labels={{ off: busy ? "Committing…" : "Confirm & Commit", on: busy ? "Committing…" : "Confirm & Commit" }}
            appearance="primary"
            disabled={busy || Boolean(rbStatus.rekordboxRunning)}
            onValueChange={() => void confirmCommitPhrases()}
          />
        </div>
      </div>
    {/if}
  </div>
{/snippet}

{#snippet abletonPanel(standaloneCard: boolean)}
  <div class="section ableton-box">
    <div class="rb-head">
      <span class="sec-title">Ableton Live Set (.als)</span>
      <div class="rb-badges">
        <span class="rb-pill ok">Self-Contained Project</span>
        <span class="rb-pill">{snapshot.sections.length} Sections</span>
      </div>
    </div>

    <p class="rb-desc">
      Creates <code>{trackName} Project/{trackName}.als</code> with tempo, beat-warped clips, Live color palette, Arrangement locators, and loopable Session scenes referencing <code>Samples/Imported/</code>.
    </p>

    <div class="als-grid">
      <label class="als-field">
        <span>Layout</span>
        <select bind:value={abletonLayout} disabled={busy}>
          <option value="both">Arrangement + Session Scenes</option>
          <option value="arrangement">Arrangement &amp; Locators Only</option>
          <option value="session">Session View Scenes Only</option>
        </select>
      </label>
      <label class="als-field">
        <span>Live Version</span>
        <select bind:value={abletonVersion} disabled={busy}>
          <option value="live12">Ableton Live 12</option>
          <option value="live11">Ableton Live 11+ (11 &amp; 12)</option>
        </select>
      </label>
    </div>

    <div class="als-tracks">
      <label class="check-row compact">
        <input type="checkbox" bind:checked={abletonIncludeMix} disabled={busy} />
        <span>Full Mix track (Complex warp)</span>
      </label>
      <label class="check-row compact" class:disabled={!hasStems}>
        <input type="checkbox" bind:checked={abletonIncludeStems} disabled={busy || !hasStems} />
        <span>
          4 Stem tracks (Drums, Bass, Vocals, Other)
          {#if !hasStems}<em class="hint-inline"> — switch to Structure mode</em>{/if}
        </span>
      </label>
    </div>

    {#if !standaloneCard}
      <div class="als-foot-inline">
        <span class="rb-dim">
          {abletonTrackCount} {abletonTrackCount === 1 ? "audio track" : "audio tracks"} ·
          {#if abletonLayout === "both"}
            {snapshot.sections.length} locators &amp; {snapshot.sections.length} scenes
          {:else if abletonLayout === "arrangement"}
            {snapshot.sections.length} Arrangement locators
          {:else}
            {snapshot.sections.length} Session scenes
          {/if}
        </span>
        <TextButton
          labels={{ off: busy ? "Exporting…" : "Export Ableton Set (.als)…", on: busy ? "Exporting…" : "Export Ableton Set (.als)…" }}
          appearance="subtle"
          disabled={busy || !canExportAbleton}
          onValueChange={submitAbleton}
        />
      </div>
    {/if}
  </div>
{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="backdrop" onclick={() => !busy && onclose()}>
  <div
    class="modal"
    role="dialog"
    aria-modal="true"
    aria-label={abletonOnly ? "Export Ableton Live Set (.als)" : markersOnly ? "Export Markers & Rekordbox 7" : "Export Audio, Ableton & Rekordbox 7"}
    onclick={(e) => e.stopPropagation()}
  >
    <div class="modal-head">
      <h2>
        {abletonOnly ? "Export to Ableton Live (.als)" : markersOnly ? "Export Markers & Rekordbox 7" : "Export"} — <span class="track">{trackName}</span>
      </h2>
      <button type="button" class="x" disabled={busy} onclick={onclose} aria-label="Close">×</button>
    </div>

    {#if abletonOnly}
      {@render abletonPanel(true)}

      <div class="section">
        <label class="check-row">
          <input type="checkbox" bind:checked={keyInNames} disabled={busy} />
          <span>Include detected musical key in locator, scene &amp; clip names (e.g. <code>chorus · Dm</code>)</span>
        </label>
      </div>

      <div class="modal-foot">
        <TextButton labels={{ off: "Cancel", on: "Cancel" }} appearance="subtle" disabled={busy} onValueChange={onclose} />
        <TextButton
          labels={{ off: busy ? "Exporting…" : "Choose Folder & Export (.als)…", on: busy ? "Exporting…" : "Choose Folder & Export (.als)…" }}
          appearance="primary"
          disabled={busy || !canExportAbleton}
          onValueChange={submitAbleton}
        />
      </div>
    {:else if markersOnly}
      <p class="intro">Save a marker/cue file (including Rekordbox 7 XML) or inspect &amp; commit Song Structure Phrases to Rekordbox 7.</p>
      <div class="marker-grid">
        {#each ORDERED_FORMATS as fmt (fmt)}
          <button type="button" class="marker-card" class:featured={fmt === "rekordbox"} disabled={busy} onclick={() => onsinglemarker(fmt)}>
            <span class="mc-title">{FORMAT_LABELS[fmt].name}</span>
            <span class="mc-desc">{FORMAT_LABELS[fmt].desc}</span>
          </button>
        {/each}
      </div>

      {@render rekordboxPanel()}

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
      {@render abletonPanel(false)}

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

      {@render rekordboxPanel()}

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
    width: 600px;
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
    flex-wrap: wrap;
  }
  .rb-badges {
    display: flex;
    align-items: center;
    gap: 5px;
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
  .rb-pill.ro {
    opacity: 0.9;
  }
  .rb-pill.ok {
    border-color: var(--live-on);
    color: var(--live-fg);
  }
  .rb-pill.warn {
    border-color: #c88a2e;
    color: var(--live-fg);
  }
  .rb-running-warn {
    padding: 6px 8px;
    border-radius: 2px;
    border: 1px solid #c88a2e;
    background: rgba(200, 138, 46, 0.14);
    color: var(--live-fg);
    font-size: 11px;
    line-height: 1.4;
  }
  .rb-meta {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 11px;
    line-height: 1.4;
  }
  .rb-preview {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 6px 8px;
    background: var(--live-surface);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
  }
  .rb-line {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    align-items: baseline;
    word-break: break-word;
  }
  .rb-k {
    font-weight: 600;
    color: var(--live-fg);
    white-space: nowrap;
  }
  .rb-path {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .rb-dim {
    color: var(--muted-text-color);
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
  .rb-confirm {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px 10px;
    background: var(--live-surface);
    border: 1px solid var(--live-on);
    border-radius: 2px;
  }
  .rb-confirm-text {
    margin: 0;
    font-size: 11px;
    line-height: 1.4;
    color: var(--live-fg);
  }
  .rb-confirm-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }
  .ableton-box {
    border-color: var(--live-on);
  }
  .als-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 8px;
  }
  .als-field {
    display: flex;
    flex-direction: column;
    gap: 3px;
    font-size: 11px;
    color: var(--muted-text-color);
  }
  .als-field select {
    background: var(--live-control);
    color: var(--live-fg);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    padding: 4px 6px;
    font: inherit;
    font-size: 11px;
  }
  .als-tracks {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .als-foot-inline {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-top: 2px;
    font-size: 11px;
  }
  .modal-foot {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 2px;
  }
</style>
