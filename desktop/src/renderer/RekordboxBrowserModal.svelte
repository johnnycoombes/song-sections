<script lang="ts">
  import { TextButton } from "@patchbayhq/svelte";
  import { onMount } from "svelte";
  import type {
    RekordboxLibrarySnapshot,
    RekordboxLibraryTrack,
    RekordboxLibraryTrackDetail,
  } from "../shared/ipc.js";

  interface Props {
    busy?: boolean;
    onclose: () => void;
    onloadlibrary: (customRoot?: string | null) => Promise<RekordboxLibrarySnapshot>;
    ongetdetail: (contentId: string, customRoot?: string | null) => Promise<RekordboxLibraryTrackDetail>;
    onchoosedbfolder: () => Promise<string | null>;
    onopentrack: (filePath: string) => void;
  }

  let { busy = false, onclose, onloadlibrary, ongetdetail, onchoosedbfolder, onopentrack }: Props = $props();

  let customRoot = $state<string | null>(null);
  let library = $state<RekordboxLibrarySnapshot | null>(null);
  let loading = $state(true);

  let selectedPlaylistId = $state<string | null>(null); // null = All Collection
  let searchQuery = $state("");
  let localOnly = $state(true);
  let sortBy = $state<"title" | "artist" | "bpm" | "key" | "duration" | "cues">("title");
  let sortDir = $state<1 | -1>(1);

  let selectedTrackId = $state<string | null>(null);
  let trackDetail = $state<RekordboxLibraryTrackDetail | null>(null);
  let detailLoading = $state(false);
  let detailRequestSeq = 0;

  // Phrase colors inspired by Rekordbox & rbox-to-live
  const PHRASE_COLORS: Record<string, string> = {
    Intro: "#d4554f",
    "Intro 1": "#d4554f",
    "Intro 2": "#bb401e",
    "Verse 1": "#526ef6",
    "Verse 2": "#5255f8",
    "Verse 3": "#6254f7",
    "Verse 4": "#7251f6",
    "Verse 5": "#8653f6",
    "Verse 6": "#9652f3",
    "Up 1": "#8036f5",
    "Up 2": "#6a35f4",
    "Up 3": "#5433f4",
    Down: "#7e35f6",
    Bridge: "#dfd65d",
    Chorus: "#4ba82d",
    "Chorus 1": "#4ba82d",
    "Chorus 2": "#4aa97f",
    Outro: "#5d84bf",
    "Outro 1": "#5d84bf",
    "Outro 2": "#5f88a8",
  };

  const HOT_CUE_COLORS: Record<string, string> = {
    A: "#e9476c",
    B: "#63acd9",
    C: "#89bf50",
    D: "#a374f6",
    E: "#68ce78",
    F: "#d26b31",
    G: "#3b59f7",
    H: "#c2af39",
  };

  const trackById = $derived.by(() => {
    const map = new Map<string, RekordboxLibraryTrack>();
    if (library) {
      for (const t of library.tracks) map.set(t.id, t);
    }
    return map;
  });

  const selectedPlaylist = $derived(
    selectedPlaylistId && library ? library.playlists.find((p) => p.id === selectedPlaylistId) ?? null : null,
  );

  const visibleTracks = $derived.by(() => {
    if (!library) return [] as RekordboxLibraryTrack[];
    let base: RekordboxLibraryTrack[];
    if (selectedPlaylist && !selectedPlaylist.isFolder) {
      base = [];
      for (const id of selectedPlaylist.trackIds) {
        const t = trackById.get(id);
        if (t) base.push(t);
      }
    } else {
      base = library.tracks;
    }

    const q = searchQuery.trim().toLowerCase();
    const filtered = base.filter((t) => {
      if (localOnly && !t.localFileExists) return false;
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        t.artist.toLowerCase().includes(q) ||
        t.album.toLowerCase().includes(q) ||
        t.genre.toLowerCase().includes(q) ||
        (t.key ?? "").toLowerCase().includes(q) ||
        (t.bpm !== null && t.bpm.toFixed(1).includes(q)) ||
        t.path.toLowerCase().includes(q)
      );
    });

    const sorted = [...filtered];
    sorted.sort((a, b) => {
      let cmp = 0;
      if (sortBy === "title") cmp = a.title.localeCompare(b.title);
      else if (sortBy === "artist") cmp = a.artist.localeCompare(b.artist) || a.title.localeCompare(b.title);
      else if (sortBy === "bpm") cmp = (a.bpm ?? -1) - (b.bpm ?? -1);
      else if (sortBy === "key") cmp = (a.key ?? "").localeCompare(b.key ?? "");
      else if (sortBy === "duration") cmp = (a.durationSec ?? -1) - (b.durationSec ?? -1);
      else if (sortBy === "cues") cmp = a.hotCueCount + a.memoryCueCount - (b.hotCueCount + b.memoryCueCount);
      return cmp * sortDir;
    });
    return sorted;
  });

  const selectedTrack = $derived(selectedTrackId ? trackById.get(selectedTrackId) ?? null : null);

  function fmtTime(sec: number | null): string {
    if (sec === null || !Number.isFinite(sec)) return "—";
    const s = Math.max(0, Math.round(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r.toString().padStart(2, "0")}`;
  }

  function sourceLabel(src: RekordboxLibrarySnapshot["source"]): string {
    if (src === "rekordbox3.settings") return "rekordbox3.settings";
    if (src === "options.json") return "options.json";
    if (src === "custom") return "custom folder";
    if (src === "default") return "default path";
    return "not found";
  }

  function toggleSort(col: typeof sortBy) {
    if (sortBy === col) {
      sortDir = sortDir === 1 ? -1 : 1;
    } else {
      sortBy = col;
      sortDir = 1;
    }
  }

  async function selectTrack(track: RekordboxLibraryTrack) {
    selectedTrackId = track.id;
    trackDetail = null;
    detailLoading = true;
    const seq = ++detailRequestSeq;
    try {
      const detail = await ongetdetail(track.id, customRoot);
      if (seq === detailRequestSeq) {
        trackDetail = detail;
      }
    } catch {
      if (seq === detailRequestSeq) {
        trackDetail = null;
      }
    } finally {
      if (seq === detailRequestSeq) {
        detailLoading = false;
      }
    }
  }

  async function loadLibrary(root: string | null = customRoot) {
    loading = true;
    selectedTrackId = null;
    trackDetail = null;
    try {
      library = await onloadlibrary(root);
      if (library.available && library.tracks.length > 0) {
        const firstLocal = library.tracks.find((t) => t.localFileExists) ?? library.tracks[0];
        if (firstLocal) void selectTrack(firstLocal);
      }
    } catch (err) {
      library = {
        available: false,
        rekordboxRunning: false,
        source: "none",
        dbPath: null,
        error: err instanceof Error ? err.message : String(err),
        tracks: [],
        playlists: [],
      };
    } finally {
      loading = false;
    }
  }

  async function browseDb() {
    if (loading || busy) return;
    const picked = await onchoosedbfolder();
    if (!picked) return;
    customRoot = picked;
    selectedPlaylistId = null;
    await loadLibrary(picked);
  }

  function openSelected(track: RekordboxLibraryTrack | null = selectedTrack) {
    if (!track || !track.localFileExists || busy) return;
    onopentrack(track.path);
  }

  function onkeydown(e: KeyboardEvent) {
    if (e.key === "Escape" && !busy) {
      e.stopPropagation();
      onclose();
    }
  }

  onMount(() => {
    void loadLibrary(null);
  });
</script>

<svelte:window onkeydowncapture={onkeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="backdrop" onclick={() => !busy && onclose()}>
  <div class="modal" role="dialog" aria-modal="true" aria-label="Rekordbox 7 Library Browser" onclick={(e) => e.stopPropagation()}>
    <div class="modal-head">
      <div class="head-left">
        <h2>Rekordbox 7 Library</h2>
        <span class="pill ro" title="Opened strictly read-only with OpenMode.ReadOnly — nothing in master.db is ever modified">
          master.db · Read-Only
        </span>
        {#if library?.available}
          <span class="pill ok">{library.tracks.length.toLocaleString()} tracks</span>
        {/if}
        {#if library?.rekordboxRunning}
          <span class="pill info" title="Reading is safe while Rekordbox is open; close Rekordbox before committing Phrase Bar changes">
            Rekordbox Open
          </span>
        {/if}
      </div>
      <div class="head-actions">
        <TextButton labels={{ off: "Refresh", on: "Refresh" }} appearance="subtle" disabled={loading || busy} onValueChange={() => void loadLibrary(customRoot)} />
        <TextButton labels={{ off: "Browse DB…", on: "Browse DB…" }} appearance="subtle" disabled={loading || busy} onValueChange={() => void browseDb()} />
        <button type="button" class="x" disabled={busy} onclick={onclose} aria-label="Close">×</button>
      </div>
    </div>

    {#if library?.dbPath}
      <div class="db-strip" title={library.dbPath}>
        <span class="db-src">Source ({sourceLabel(library.source)}):</span>
        <code>{library.dbPath}</code>
      </div>
    {/if}

    {#if loading}
      <div class="center-state">Opening Rekordbox 7 library (read-only)…</div>
    {:else if !library?.available}
      <div class="center-state error-state">
        <p class="err-title">Could not open Rekordbox 7 library</p>
        <p class="err-msg">{library?.error ?? "Rekordbox master.db was not found."}</p>
        <p class="err-hint">
          Click <strong>Browse DB…</strong> to select the folder containing your Rekordbox <code>master.db</code> (for example
          <code>%APPDATA%\Pioneer\rekordbox</code> or <code>D:\PIONEER\Master</code>).
        </p>
      </div>
    {:else}
      <div class="browser-body">
        <aside class="playlists" aria-label="Rekordbox playlists">
          <div class="side-title">Playlists</div>
          <button
            type="button"
            class="pl-item"
            class:active={selectedPlaylistId === null}
            onclick={() => (selectedPlaylistId = null)}
          >
            <span class="pl-name">All Collection</span>
            <span class="pl-count">{library.tracks.length}</span>
          </button>
          {#each library.playlists as pl (pl.id)}
            {#if pl.isFolder}
              <div class="pl-folder" style:padding-left="{10 + pl.depth * 12}px" title={pl.name}>
                ▸ {pl.name}
              </div>
            {:else}
              <button
                type="button"
                class="pl-item"
                class:active={selectedPlaylistId === pl.id}
                style:padding-left="{10 + pl.depth * 12}px"
                title={pl.isSmart ? `${pl.name} (Smart Playlist)` : pl.name}
                onclick={() => (selectedPlaylistId = pl.id)}
              >
                <span class="pl-name">{pl.name}</span>
                <span class="pl-count">{pl.trackIds.length}</span>
              </button>
            {/if}
          {/each}
        </aside>

        <section class="tracks-pane">
          <div class="toolbar">
            <input
              type="search"
              class="search"
              placeholder="Search title, artist, album, genre, key, BPM…"
              bind:value={searchQuery}
            />
            <label class="filter-check">
              <input type="checkbox" bind:checked={localOnly} />
              <span>Local files only</span>
            </label>
            <span class="showing">{visibleTracks.length.toLocaleString()} shown</span>
          </div>

          <div class="table-wrap">
            {#if visibleTracks.length === 0}
              <div class="empty-table">
                {selectedPlaylist?.isSmart
                  ? "Smart playlists are evaluated dynamically by Rekordbox — select All Collection or a standard playlist."
                  : "No matching tracks."}
              </div>
            {:else}
              <table>
                <thead>
                  <tr>
                    <th class="col-title"><button type="button" onclick={() => toggleSort("title")}>Title{sortBy === "title" ? (sortDir === 1 ? " ▲" : " ▼") : ""}</button></th>
                    <th class="col-artist"><button type="button" onclick={() => toggleSort("artist")}>Artist{sortBy === "artist" ? (sortDir === 1 ? " ▲" : " ▼") : ""}</button></th>
                    <th class="col-num"><button type="button" onclick={() => toggleSort("bpm")}>BPM{sortBy === "bpm" ? (sortDir === 1 ? " ▲" : " ▼") : ""}</button></th>
                    <th class="col-key"><button type="button" onclick={() => toggleSort("key")}>Key{sortBy === "key" ? (sortDir === 1 ? " ▲" : " ▼") : ""}</button></th>
                    <th class="col-num"><button type="button" onclick={() => toggleSort("duration")}>Time{sortBy === "duration" ? (sortDir === 1 ? " ▲" : " ▼") : ""}</button></th>
                    <th class="col-cues"><button type="button" onclick={() => toggleSort("cues")}>Cues{sortBy === "cues" ? (sortDir === 1 ? " ▲" : " ▼") : ""}</button></th>
                  </tr>
                </thead>
                <tbody>
                  {#each visibleTracks as track (track.id)}
                    <tr
                      class:selected={selectedTrackId === track.id}
                      class:missing={!track.localFileExists}
                      onclick={() => void selectTrack(track)}
                      ondblclick={() => openSelected(track)}
                      title={track.localFileExists ? `${track.path}\nDouble-click to open & analyze` : `Unavailable locally: ${track.path}`}
                    >
                      <td class="col-title">{track.title}</td>
                      <td class="col-artist">{track.artist || "—"}</td>
                      <td class="col-num">{track.bpm !== null ? track.bpm.toFixed(1) : "—"}</td>
                      <td class="col-key">{track.key ?? "—"}</td>
                      <td class="col-num">{fmtTime(track.durationSec)}</td>
                      <td class="col-cues">
                        {#if track.hotCueCount > 0}<span class="mini-tag hot">{track.hotCueCount}H</span>{/if}
                        {#if track.memoryCueCount > 0}<span class="mini-tag mem">{track.memoryCueCount}M</span>{/if}
                        {#if track.hotCueCount === 0 && track.memoryCueCount === 0}<span class="dim">—</span>{/if}
                      </td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            {/if}
          </div>
        </section>

        <aside class="detail-pane" aria-label="Track details">
          {#if !selectedTrack}
            <div class="detail-empty">Select a track to inspect its Rekordbox phrases &amp; cues (read-only).</div>
          {:else}
            <div class="detail-head">
              <div class="detail-title" title={selectedTrack.title}>{selectedTrack.title}</div>
              <div class="detail-artist">{selectedTrack.artist || "Unknown Artist"}</div>
              {#if selectedTrack.album || selectedTrack.genre}
                <div class="detail-sub">{[selectedTrack.album, selectedTrack.genre].filter(Boolean).join(" · ")}</div>
              {/if}
            </div>

            <div class="detail-stats">
              <div class="stat"><span class="sk">BPM</span><span class="sv">{selectedTrack.bpm !== null ? selectedTrack.bpm.toFixed(2) : "—"}</span></div>
              <div class="stat"><span class="sk">Key</span><span class="sv">{selectedTrack.key ?? "—"}</span></div>
              <div class="stat"><span class="sk">Length</span><span class="sv">{fmtTime(selectedTrack.durationSec)}</span></div>
            </div>

            <div class="detail-section">
              <div class="sec-label">
                Rekordbox Phrases (PSSI)
                {#if trackDetail?.phraseMood}<span class="mood-tag">{trackDetail.phraseMood}</span>{/if}
              </div>
              {#if detailLoading}
                <div class="dim">Reading ANLZ0000.EXT…</div>
              {:else if trackDetail && trackDetail.phrases.length > 0}
                <div class="chip-list">
                  {#each trackDetail.phrases as p (p.index)}
                    <span class="phrase-chip" style:border-left-color={PHRASE_COLORS[p.label] ?? "#888"}>
                      <span class="pc-label">{p.label}</span>
                      <span class="pc-time">{fmtTime(p.timeSec)}</span>
                    </span>
                  {/each}
                </div>
              {:else}
                <div class="dim">No Rekordbox phrase bar yet — open in Song Sections to detect &amp; commit phrases.</div>
              {/if}
            </div>

            <div class="detail-section">
              <div class="sec-label">Rekordbox Cues ({trackDetail?.cues.length ?? selectedTrack.hotCueCount + selectedTrack.memoryCueCount})</div>
              {#if detailLoading}
                <div class="dim">Reading cues…</div>
              {:else if trackDetail && trackDetail.cues.length > 0}
                <div class="cue-list">
                  {#each trackDetail.cues as cue, idx (idx)}
                    <div class="cue-row">
                      <span
                        class="cue-badge"
                        class:hot={cue.isHotCue}
                        style:background={cue.isHotCue ? HOT_CUE_COLORS[cue.slot] ?? "var(--live-on)" : undefined}
                      >
                        {cue.isHotCue ? cue.slot : "M"}
                      </span>
                      <span class="cue-time">{fmtTime(cue.timeSec)}{cue.endTimeSec !== null ? `–${fmtTime(cue.endTimeSec)}` : ""}</span>
                      <span class="cue-comment" title={cue.comment}>{cue.comment || (cue.isHotCue ? `Hot Cue ${cue.slot}` : "Memory Cue")}</span>
                    </div>
                  {/each}
                </div>
              {:else}
                <div class="dim">No Hot Cues or Memory Cues stored in Rekordbox.</div>
              {/if}
            </div>

            <div class="detail-file" title={selectedTrack.path}>
              {#if selectedTrack.localFileExists}
                <span class="file-ok">Local file ready</span>
              {:else}
                <span class="file-miss">File not found locally (streaming or moved)</span>
              {/if}
              <code>{selectedTrack.path || "No path"}</code>
            </div>

            <div class="detail-cta">
              <TextButton
                labels={{ off: "Open & Analyze in Song Sections", on: "Open & Analyze in Song Sections" }}
                appearance="primary"
                disabled={busy || !selectedTrack.localFileExists}
                onValueChange={() => openSelected(selectedTrack)}
              />
            </div>
          {/if}
        </aside>
      </div>
    {/if}
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 110;
    background: rgba(0, 0, 0, 0.6);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 18px;
  }
  .modal {
    width: 1080px;
    max-width: calc(100vw - 36px);
    height: 680px;
    max-height: calc(100vh - 36px);
    background: var(--live-surface);
    border: 1px solid var(--live-frame);
    border-radius: 3px;
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.5);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    color: var(--live-fg);
    font-family: var(--control-font);
    font-size: 12px;
  }
  .modal-head {
    flex: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 14px;
    background: var(--live-area);
    border-bottom: 1px solid var(--live-frame);
  }
  .head-left {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    min-width: 0;
  }
  .head-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  h2 {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
  }
  .pill {
    font-size: 10px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 2px;
    background: var(--live-control);
    border: 1px solid var(--live-frame);
    color: var(--muted-text-color);
    white-space: nowrap;
  }
  .pill.ok {
    border-color: var(--live-on);
    color: var(--live-fg);
  }
  .pill.info {
    border-color: #c88a2e;
    color: var(--live-fg);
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
  .db-strip {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 14px;
    font-size: 11px;
    color: var(--muted-text-color);
    border-bottom: 1px solid var(--live-frame);
    overflow: hidden;
    white-space: nowrap;
  }
  .db-strip code {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  code {
    font-family: ui-monospace, Consolas, monospace;
    font-size: 11px;
  }
  .center-state {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 28px;
    text-align: center;
    color: var(--muted-text-color);
    gap: 8px;
  }
  .err-title {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
    color: var(--live-fg);
  }
  .err-msg,
  .err-hint {
    margin: 0;
    max-width: 520px;
    line-height: 1.45;
  }
  .browser-body {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: 200px 1fr 270px;
  }
  .playlists {
    border-right: 1px solid var(--live-frame);
    background: var(--live-area);
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    padding: 6px 0;
  }
  .side-title {
    font-size: 10px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    color: var(--muted-text-color);
    padding: 4px 10px 6px;
  }
  .pl-folder {
    font-size: 11px;
    font-weight: 600;
    color: var(--muted-text-color);
    padding: 4px 10px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pl-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    width: 100%;
    padding: 5px 10px;
    background: transparent;
    border: none;
    color: var(--live-fg);
    font: inherit;
    font-size: 11px;
    text-align: left;
    cursor: pointer;
  }
  .pl-item:hover {
    background: var(--live-control);
  }
  .pl-item.active {
    background: var(--live-control);
    border-left: 2px solid var(--live-on);
    font-weight: 600;
  }
  .pl-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pl-count {
    flex: none;
    font-size: 10px;
    color: var(--muted-text-color);
  }
  .tracks-pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .toolbar {
    flex: none;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 10px;
    border-bottom: 1px solid var(--live-frame);
    background: var(--live-area);
  }
  .search {
    flex: 1;
    min-width: 120px;
    padding: 5px 8px;
    background: var(--live-surface);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    color: var(--live-fg);
    font: inherit;
    font-size: 12px;
  }
  .filter-check {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    color: var(--muted-text-color);
    white-space: nowrap;
    cursor: pointer;
  }
  .filter-check input {
    accent-color: var(--live-on);
  }
  .showing {
    font-size: 11px;
    color: var(--muted-text-color);
    white-space: nowrap;
  }
  .table-wrap {
    flex: 1;
    min-height: 0;
    overflow: auto;
  }
  .empty-table {
    padding: 28px 16px;
    text-align: center;
    color: var(--muted-text-color);
  }
  table {
    width: 100%;
    border-collapse: collapse;
    table-layout: fixed;
    font-size: 11px;
  }
  thead th {
    position: sticky;
    top: 0;
    z-index: 2;
    background: var(--live-area);
    border-bottom: 1px solid var(--live-frame);
    text-align: left;
    padding: 0;
  }
  thead th button {
    width: 100%;
    padding: 6px 8px;
    background: none;
    border: none;
    color: var(--muted-text-color);
    font: inherit;
    font-weight: 600;
    text-align: left;
    cursor: pointer;
  }
  thead th button:hover {
    color: var(--live-fg);
  }
  tbody tr {
    border-bottom: 1px solid rgba(255, 255, 255, 0.04);
    cursor: pointer;
  }
  tbody tr:hover {
    background: var(--live-area);
  }
  tbody tr.selected {
    background: var(--live-control);
  }
  tbody tr.missing {
    opacity: 0.5;
  }
  tbody td {
    padding: 5px 8px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .col-title {
    width: 36%;
  }
  .col-artist {
    width: 24%;
  }
  .col-num {
    width: 10%;
    text-align: right;
  }
  .col-key {
    width: 9%;
  }
  .col-cues {
    width: 11%;
  }
  .mini-tag {
    display: inline-block;
    font-size: 9px;
    font-weight: 600;
    padding: 0 4px;
    border-radius: 2px;
    margin-right: 3px;
    border: 1px solid var(--live-frame);
  }
  .mini-tag.hot {
    border-color: var(--live-on);
  }
  .detail-pane {
    border-left: 1px solid var(--live-frame);
    background: var(--live-area);
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    overflow-y: auto;
    min-height: 0;
  }
  .detail-empty {
    margin: auto;
    text-align: center;
    color: var(--muted-text-color);
    line-height: 1.4;
  }
  .detail-head {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .detail-title {
    font-size: 13px;
    font-weight: 600;
    word-break: break-word;
  }
  .detail-artist {
    font-size: 12px;
    color: var(--muted-text-color);
  }
  .detail-sub {
    font-size: 11px;
    color: var(--muted-text-color);
    opacity: 0.85;
  }
  .detail-stats {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 6px;
  }
  .stat {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 6px 8px;
    background: var(--live-surface);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
  }
  .sk {
    font-size: 10px;
    color: var(--muted-text-color);
    text-transform: uppercase;
  }
  .sv {
    font-size: 12px;
    font-weight: 600;
  }
  .detail-section {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .sec-label {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 10px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted-text-color);
  }
  .mood-tag {
    font-size: 9px;
    padding: 0 5px;
    border-radius: 2px;
    border: 1px solid var(--live-frame);
    background: var(--live-control);
    color: var(--live-fg);
  }
  .chip-list {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .phrase-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 6px;
    background: var(--live-surface);
    border: 1px solid var(--live-frame);
    border-left-width: 3px;
    border-radius: 2px;
    font-size: 10px;
  }
  .pc-label {
    font-weight: 600;
  }
  .pc-time {
    color: var(--muted-text-color);
  }
  .cue-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 150px;
    overflow-y: auto;
  }
  .cue-row {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
  }
  .cue-badge {
    flex: none;
    min-width: 18px;
    height: 16px;
    line-height: 16px;
    text-align: center;
    border-radius: 2px;
    font-size: 10px;
    font-weight: 700;
    background: var(--live-control);
    border: 1px solid var(--live-frame);
    color: var(--live-fg);
  }
  .cue-badge.hot {
    border-color: transparent;
    color: #fff;
  }
  .cue-time {
    flex: none;
    font-family: ui-monospace, Consolas, monospace;
    font-size: 10px;
    color: var(--muted-text-color);
  }
  .cue-comment {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .detail-file {
    margin-top: auto;
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 6px 8px;
    background: var(--live-surface);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    font-size: 10px;
    word-break: break-all;
  }
  .file-ok {
    color: var(--live-on);
    font-weight: 600;
  }
  .file-miss {
    color: #c88a2e;
    font-weight: 600;
  }
  .detail-cta {
    display: flex;
    justify-content: stretch;
  }
  .detail-cta :global(button) {
    width: 100%;
  }
  .dim {
    font-size: 11px;
    color: var(--muted-text-color);
    line-height: 1.4;
  }
</style>
