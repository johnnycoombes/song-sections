<script lang="ts">
  import "@patchbayhq/svelte/styles.css";
  import "../../../src/dialog/liveTheme.css";
  import { TextButton } from "@patchbayhq/svelte";
  import { onDestroy, onMount } from "svelte";
  import CueView from "../../../src/dialog/CueView.svelte";
  import StructureView from "../../../src/dialog/StructureView.svelte";
  import type { DialogResult } from "../../../src/dialog/protocol.js";
  import type {
    AbletonExportOptions,
    AppInitState,
    BatchExportOptions,
    BeatgridOverride,
    DesktopApi,
    ExportResult,
    MarkerFormat,
    ModelsStatus,
    ProgressEvent,
    RecentFile,
    RekordboxPhraseMood,
    SessionPayload,
    SettingsState,
    StandaloneExportSnapshot,
  } from "../shared/ipc.js";
  import BeatgridModal from "./BeatgridModal.svelte";
  import ExportModal from "./ExportModal.svelte";
  import RekordboxBrowserModal from "./RekordboxBrowserModal.svelte";
  import SettingsModal from "./SettingsModal.svelte";

  const api: DesktopApi = (window as unknown as { songSections: DesktopApi }).songSections;

  let version = $state("1.0.7");
  let recentFiles = $state<RecentFile[]>([]);
  let models = $state<ModelsStatus | null>(null);
  let settings = $state<SettingsState | null>(null);
  let settingsOpen = $state(false);
  let settingsBusy = $state(false);
  let rekordboxBrowserOpen = $state(false);
  let beatgridOpen = $state(false);
  let session = $state<SessionPayload | null>(null);
  let progress = $state<ProgressEvent | null>(null);
  let dragging = $state(false);
  let dragDepth = 0;
  let exporting = $state(false);
  let toast = $state<{ kind: "ok" | "error"; text: string; path?: string } | null>(null);
  let toastTimer: ReturnType<typeof setTimeout> | undefined;

  let exportModal = $state<{ snapshot: StandaloneExportSnapshot; markersOnly: boolean; abletonOnly?: boolean } | null>(null);
  let cueView = $state<CueView>();
  let structureView = $state<StructureView>();

  function showToast(kind: "ok" | "error", text: string, path?: string) {
    if (toastTimer) clearTimeout(toastTimer);
    toast = { kind, text, path };
    toastTimer = setTimeout(() => {
      toast = null;
    }, kind === "error" ? 10000 : 8000);
  }

  function formatDuration(sec: number): string {
    const s = Math.max(0, Math.round(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${String(r).padStart(2, "0")}`;
  }

  async function refreshInit() {
    const init: AppInitState = await api.getInitState();
    version = init.version;
    recentFiles = init.recentFiles;
    models = init.models;
    settings = init.settings;
    return init;
  }

  async function openSettings() {
    exportModal = null;
    try {
      settings = await api.getSettings();
      settingsOpen = true;
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    }
  }

  async function chooseCacheFolder(moveExisting: boolean) {
    if (settingsBusy) return;
    try {
      const picked = await api.chooseCacheFolderDialog();
      if (!picked) return;
      settingsBusy = true;
      const res = await api.setCacheFolder(picked, moveExisting);
      settings = res.settings;
      models = res.models;
      const movedNote = res.movedDirs.length > 0 ? ` (moved ${res.movedDirs.join(", ")})` : "";
      showToast("ok", `Cache folder updated${movedNote}`, res.settings.cacheDir);
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      settingsBusy = false;
    }
  }

  async function resetCacheFolder(moveExisting: boolean) {
    if (settingsBusy) return;
    settingsBusy = true;
    try {
      const res = await api.setCacheFolder(null, moveExisting);
      settings = res.settings;
      models = res.models;
      const movedNote = res.movedDirs.length > 0 ? ` (moved ${res.movedDirs.join(", ")})` : "";
      showToast("ok", `Cache folder reset to default${movedNote}`, res.settings.cacheDir);
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      settingsBusy = false;
    }
  }

  async function clearCacheNow() {
    if (settingsBusy) return;
    settingsBusy = true;
    try {
      const res = await api.clearCache();
      settings = res.settings;
      const mb = (res.clearedBytes / (1024 * 1024)).toFixed(1);
      showToast("ok", `Cleared ${mb} MB of cached analyses and stems.`);
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      settingsBusy = false;
    }
  }

  async function openPath(filePath: string) {
    if (!filePath) return;
    exportModal = null;
    try {
      const next = await api.openFile(filePath);
      if (next) {
        session = next;
        const init = await api.getInitState();
        recentFiles = init.recentFiles;
        models = init.models;
      }
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    }
  }

  async function openDialog() {
    const picked = await api.openFileDialog();
    if (picked) await openPath(picked);
  }

  async function downloadModelsNow() {
    try {
      models = await api.downloadModels();
      if (models.installed) {
        showToast("ok", "Structure analysis models installed and ready.");
      }
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    }
  }

  function currentSnapshot(): StandaloneExportSnapshot | null {
    if (!session) return null;
    if (session.payload.mode === "cue" && cueView) {
      return cueView.getExportSnapshot();
    }
    if (session.payload.mode === "structure" && structureView) {
      return structureView.getExportSnapshot();
    }
    return null;
  }

  function openExportDialog(markersOnly = false, snapshot?: StandaloneExportSnapshot, abletonOnly = false) {
    const snap = snapshot ?? currentSnapshot();
    if (!snap) return;
    exportModal = { snapshot: snap, markersOnly, abletonOnly };
  }

  async function handleViewAction(result: DialogResult) {
    if (result.action === "cancel") return;
    try {
      if (result.action === "switch") {
        const next = await api.switchMode(result.mode, {
          download: result.download,
          prefs: result.prefs,
          keyInNames: result.keyInNames,
        });
        if (next) session = next;
        models = (await api.getInitState()).models;
        return;
      }
      if (result.action === "reanalyse") {
        const next = await api.reanalyse(result.prefs, result.keyInNames);
        if (next) session = next;
        return;
      }
      if (result.action === "send") {
        exporting = true;
        try {
          const res: ExportResult = await api.quickExport({
            target: result.target,
            source: result.source,
            index: result.index,
            sections: result.sections,
            unit: result.unit,
            stems: result.stems,
            keyInNames: result.keyInNames ?? true,
            prefs: result.prefs,
          });
          if (!res.cancelled) {
            showToast("ok", res.summary, res.outputPath);
          }
        } finally {
          exporting = false;
        }
      }
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    }
  }

  async function handleBatchExport(opts: BatchExportOptions) {
    exporting = true;
    try {
      const res = await api.batchExport(opts);
      if (!res.cancelled) {
        exportModal = null;
        showToast("ok", res.summary, res.outputPath);
      }
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      exporting = false;
    }
  }

  async function handleAbletonExport(opts: AbletonExportOptions) {
    exporting = true;
    try {
      const res = await api.exportAbletonProject(opts);
      if (!res.cancelled) {
        exportModal = null;
        showToast("ok", res.summary, res.outputPath);
      }
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      exporting = false;
    }
  }

  async function handleSingleMarkerExport(format: MarkerFormat | "all") {
    if (!exportModal) return;
    exporting = true;
    try {
      const res = await api.exportMarkers(exportModal.snapshot, format);
      if (!res.cancelled) {
        exportModal = null;
        showToast("ok", res.summary, res.outputPath);
      }
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      exporting = false;
    }
  }

  async function handleWriteRekordboxPhrases(mood: RekordboxPhraseMood, customRoot?: string | null) {
    if (!exportModal) return;
    exporting = true;
    try {
      const res = await api.writeRekordboxPhrases(exportModal.snapshot, mood, customRoot);
      exportModal = null;
      showToast("ok", res.summary, res.extPath);
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      exporting = false;
    }
  }

  async function handleApplyBeatgrid(override: BeatgridOverride | null) {
    exporting = true;
    try {
      const next = await api.applyBeatgrid(override);
      if (next) session = next;
      beatgridOpen = false;
      showToast(
        "ok",
        override
          ? `Applied ${override.mode === "warp" ? "bar-warped" : "constant"} beatgrid (${override.bpm.toFixed(2)} BPM · ${override.downbeats.length} bars).`
          : "Reset beatgrid to auto-detected beats.",
      );
    } catch (err) {
      showToast("error", err instanceof Error ? err.message : String(err));
    } finally {
      exporting = false;
    }
  }

  function onDragEnter(e: DragEvent) {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    dragDepth++;
    dragging = true;
  }

  function onDragOver(e: DragEvent) {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  }

  function onDragLeave(e: DragEvent) {
    if (!e.dataTransfer?.types.includes("Files")) return;
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dragging = false;
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    dragDepth = 0;
    dragging = false;
    const file = e.dataTransfer?.files?.[0];
    if (!file) return;
    const filePath = api.getPathForFile(file);
    if (filePath) void openPath(filePath);
  }

  const unsubs: Array<() => void> = [];
  onMount(() => {
    unsubs.push(api.onProgress((p) => (progress = p)));
    unsubs.push(api.onError((msg) => showToast("error", msg)));
    unsubs.push(api.onOpenFileRequest((filePath) => void openPath(filePath)));
    unsubs.push(
      api.onMenuAction((action) => {
        if (action === "open") void openDialog();
        else if (action === "rekordbox-library") rekordboxBrowserOpen = true;
        else if (action === "beatgrid-editor") {
          if (session) beatgridOpen = true;
        }
        else if (action === "export") openExportDialog(false);
        else if (action === "export-ableton") openExportDialog(false, undefined, true);
        else if (action === "export-markers") openExportDialog(true);
        else if (action === "settings") void openSettings();
      }),
    );

    void refreshInit().then((init) => {
      if (init.initialFile) void openPath(init.initialFile);
    });
  });

  onDestroy(() => {
    for (const fn of unsubs) fn();
    if (toastTimer) clearTimeout(toastTimer);
  });
</script>

<svelte:window
  ondragenter={onDragEnter}
  ondragover={onDragOver}
  ondragleave={onDragLeave}
  ondrop={onDrop}
/>

<div class="desktop-shell">
  <div class="topbar">
    <div class="brand">
      <span class="brand-dot" aria-hidden="true"></span>
      <span class="brand-name">Song Sections</span>
      <span class="brand-tag">Standalone</span>
    </div>

    <div class="topbar-actions">
      <TextButton labels={{ off: "Open Audio File…", on: "Open Audio File…" }} appearance="subtle" onValueChange={openDialog} />
      <TextButton
        labels={{ off: "Rekordbox 7 Library…", on: "Rekordbox 7 Library…" }}
        appearance="subtle"
        onValueChange={() => (rekordboxBrowserOpen = true)}
      />
      {#if session}
        <TextButton
          labels={{
            off: session.beatgridOverride ? "Beatgrid & Click*…" : "Beatgrid & Click…",
            on: session.beatgridOverride ? "Beatgrid & Click*…" : "Beatgrid & Click…",
          }}
          appearance="subtle"
          onValueChange={() => (beatgridOpen = true)}
        />
        <TextButton
          labels={{ off: "Export Ableton (.als)…", on: "Export Ableton (.als)…" }}
          appearance="subtle"
          onValueChange={() => openExportDialog(false, undefined, true)}
        />
        <span class="meta-pill">{formatDuration(session.payload.durationSec)}</span>
        {#if session.bpm}
          <span class="meta-pill">{Math.round(session.bpm)} BPM</span>
        {/if}
        {#if session.hasStems}
          <span class="meta-pill accent">4 Stems Ready</span>
        {/if}
      {/if}
    </div>

    <div class="topbar-right">
      {#if models && !models.installed && models.supported}
        <button type="button" class="model-btn" onclick={downloadModelsNow} title="Download HT Demucs + allin1 ONNX model weights (~95 MB)">
          Download AI Models (~{Math.round(models.downloadBytes / 1e6)} MB)
        </button>
      {:else if models?.installed}
        <span class="meta-pill ok" title="HT Demucs + allin1 Structure models installed">AI Models Ready</span>
      {/if}
      <button type="button" class="settings-btn" onclick={() => void openSettings()} title={settings ? `Cache folder: ${settings.cacheDir}` : "Settings (Ctrl+,)"}>
        Settings…
      </button>
    </div>
  </div>

  <div class="workspace">
    {#if session}
      {#key session.sessionKey}
        {#if session.payload.mode === "cue"}
          <CueView
            bind:this={cueView}
            payload={session.payload}
            standalone={true}
            onaction={handleViewAction}
            onexport={(snap) => openExportDialog(false, snap)}
            onexportmarkers={(snap) => openExportDialog(true, snap)}
          />
        {:else}
          <StructureView
            bind:this={structureView}
            payload={session.payload}
            standalone={true}
            onaction={handleViewAction}
            onexport={(snap) => openExportDialog(false, snap)}
            onexportmarkers={(snap) => openExportDialog(true, snap)}
          />
        {/if}
      {/key}
    {:else}
      <div class="welcome">
        <div class="drop-card">
          <div class="hero-bars" aria-hidden="true">
            <span style="height:36%;background:#5c9ce6"></span>
            <span style="height:68%;background:#5c9ce6"></span>
            <span style="height:92%;background:#ffb901"></span>
            <span style="height:54%;background:#ffb901"></span>
            <span style="height:80%;background:#e76942"></span>
            <span style="height:100%;background:#e76942"></span>
            <span style="height:62%;background:#6cc686"></span>
            <span style="height:44%;background:#6cc686"></span>
          </div>
          <h1>Drop an audio file to find its sections</h1>
          <p class="subtitle">
            Cue point detection, AI stem separation (HT Demucs), named song sections &amp; repeating stem patterns (allin1),
            musical key detection, and exports to Ableton Live (.als), Rekordbox 7 &amp; sample-accurate WAVs.
          </p>
          <div class="open-row">
            <TextButton labels={{ off: "Open Audio File…", on: "Open Audio File…" }} appearance="primary" onValueChange={openDialog} />
            <TextButton
              labels={{ off: "Browse Rekordbox 7 Library…", on: "Browse Rekordbox 7 Library…" }}
              appearance="subtle"
              onValueChange={() => (rekordboxBrowserOpen = true)}
            />
          </div>
          <div class="formats">WAV · AIF · AIFF · AIFC · MP3 · FLAC · OGG · Opus · M4A · AAC · WMA · WebM · MP4</div>

          {#if models && !models.installed && models.supported}
            <div class="model-banner">
              <div>
                <strong>Structure &amp; Stem Separation Models</strong>
                <p>Cue points work immediately offline. Structure mode (stems, named sections, patterns) downloads ~{Math.round(models.downloadBytes / 1e6)} MB of open-source weights from Hugging Face (~{Math.round(models.diskBytes / 1e6)} MB on disk).</p>
              </div>
              <TextButton labels={{ off: "Download Models", on: "Download Models" }} appearance="subtle" onValueChange={downloadModelsNow} />
            </div>
          {/if}

          {#if recentFiles.length > 0}
            <div class="recent">
              <div class="recent-title">Recent Files</div>
              <div class="recent-list">
                {#each recentFiles as item (item.path)}
                  <button type="button" class="recent-item" onclick={() => openPath(item.path)} title={item.path}>
                    <span class="r-name">{item.name}</span>
                    <span class="r-path">{item.path}</span>
                  </button>
                {/each}
              </div>
            </div>
          {/if}
        </div>
        <div class="welcome-foot">Song Sections v{version} · Standalone Windows Desktop App (with rbox-js GPL-3.0)</div>
      </div>
    {/if}
  </div>

  {#if toast}
    <div class="toast" class:error={toast.kind === "error"} role={toast.kind === "error" ? "alert" : "status"}>
      <span class="toast-text">{toast.text}</span>
      {#if toast.path}
        <button type="button" class="toast-btn" onclick={() => api.openPathInExplorer(toast!.path!)}>Open Folder</button>
      {/if}
      <button type="button" class="toast-x" onclick={() => (toast = null)} aria-label="Dismiss">×</button>
    </div>
  {/if}

  {#if exportModal && session}
    <ExportModal
      trackName={session.trackName}
      snapshot={exportModal.snapshot}
      hasStems={session.hasStems}
      markersOnly={exportModal.markersOnly}
      abletonOnly={Boolean(exportModal.abletonOnly)}
      busy={exporting}
      onclose={() => (exportModal = null)}
      onbatch={handleBatchExport}
      onexportableton={handleAbletonExport}
      onsinglemarker={handleSingleMarkerExport}
      onfindrekordbox={(mood, root) => api.findRekordboxAnlz(exportModal!.snapshot, mood, root)}
      onchooserekordboxroot={() => api.chooseRekordboxAnlzRoot()}
      onwriterekordboxphrases={handleWriteRekordboxPhrases}
    />
  {/if}

  {#if rekordboxBrowserOpen}
    <RekordboxBrowserModal
      busy={Boolean(progress)}
      onclose={() => (rekordboxBrowserOpen = false)}
      onloadlibrary={(root) => api.loadRekordboxLibrary(root)}
      ongetdetail={(id, root) => api.getRekordboxTrackDetail(id, root)}
      onchoosedbfolder={() => api.chooseRekordboxAnlzRoot()}
      onopentrack={(filePath) => {
        rekordboxBrowserOpen = false;
        void openPath(filePath);
      }}
    />
  {/if}

  {#if beatgridOpen && session}
    <BeatgridModal
      trackName={session.trackName}
      audioUrl={session.payload.audioUrl}
      durationSec={session.payload.durationSec}
      waveform={session.payload.waveform}
      detectedBpm={session.bpm}
      detectedBeats={session.beats}
      detectedDownbeats={session.downbeats}
      initialOverride={session.beatgridOverride ?? null}
      busy={exporting}
      onclose={() => (beatgridOpen = false)}
      onapply={handleApplyBeatgrid}
    />
  {/if}

  {#if settingsOpen && settings}
    <SettingsModal
      {settings}
      busy={settingsBusy}
      onclose={() => (settingsOpen = false)}
      onchoosefolder={(move) => void chooseCacheFolder(move)}
      onresetfolder={(move) => void resetCacheFolder(move)}
      onopenfolder={() => void api.openCacheFolder()}
      onclearcache={() => void clearCacheNow()}
    />
  {/if}

  {#if progress}
    <div class="progress-backdrop" role="dialog" aria-modal="true" aria-label={progress.title}>
      <div class="progress-card">
        <div class="p-title">{progress.title}</div>
        <div class="p-text">{progress.text}</div>
        <div class="p-bar">
          <div class="p-fill" style:width="{progress.percent}%"></div>
        </div>
        <div class="p-foot">
          <span class="p-pct">{progress.percent}%</span>
          {#if progress.cancellable}
            <TextButton labels={{ off: "Cancel", on: "Cancel" }} appearance="subtle" onValueChange={() => void api.cancelOperation()} />
          {/if}
        </div>
      </div>
    </div>
  {/if}

  {#if dragging}
    <div class="drag-overlay">
      <div class="drag-box">Drop audio file to open in Song Sections</div>
    </div>
  {/if}
</div>

<style>
  :global(html),
  :global(body),
  :global(#app) {
    margin: 0;
    height: 100%;
    background: var(--live-surface);
    color: var(--text-color);
    font-family: var(--control-font);
    overflow: hidden;
  }

  .desktop-shell {
    display: flex;
    flex-direction: column;
    height: 100vh;
    width: 100vw;
    overflow: hidden;
  }

  .topbar {
    flex: none;
    height: 36px;
    padding: 0 14px;
    display: flex;
    align-items: center;
    gap: 12px;
    background: var(--live-area);
    border-bottom: 1px solid var(--live-frame);
    font-size: 12px;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 7px;
    font-weight: 600;
  }
  .brand-dot {
    width: 9px;
    height: 9px;
    border-radius: 2px;
    background: var(--live-on);
  }
  .brand-tag {
    font-size: 10px;
    font-weight: 500;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    padding: 1px 5px;
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    color: var(--muted-text-color);
  }
  .topbar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .topbar-right {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .meta-pill {
    font-size: 11px;
    padding: 2px 7px;
    border-radius: 2px;
    background: var(--live-control);
    border: 1px solid var(--live-frame);
    color: var(--muted-text-color);
    white-space: nowrap;
  }
  .meta-pill.accent {
    border-color: var(--live-on);
    color: var(--live-fg);
  }
  .meta-pill.ok {
    color: var(--live-fg);
  }
  .model-btn,
  .settings-btn {
    padding: 3px 9px;
    font: inherit;
    font-size: 11px;
    background: var(--live-control);
    color: var(--live-fg);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    cursor: pointer;
    white-space: nowrap;
  }
  .model-btn {
    border-color: var(--live-on);
  }
  .model-btn:hover {
    background: var(--live-on);
    color: var(--live-on-fg);
  }
  .settings-btn:hover {
    border-color: var(--live-on);
  }

  .workspace {
    flex: 1 1 auto;
    min-height: 0;
    position: relative;
    overflow: hidden;
  }

  .welcome {
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: 24px;
    box-sizing: border-box;
    gap: 16px;
  }
  .drop-card {
    width: 620px;
    max-width: 100%;
    padding: 28px 32px;
    background: var(--live-area);
    border: 1px dashed var(--live-frame);
    border-radius: 4px;
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 12px;
  }
  .hero-bars {
    display: flex;
    align-items: flex-end;
    gap: 5px;
    height: 44px;
    margin-bottom: 4px;
  }
  .hero-bars span {
    width: 7px;
    border-radius: 2px;
  }
  .drop-card h1 {
    margin: 0;
    font-size: 18px;
    font-weight: 600;
  }
  .subtitle {
    margin: 0;
    max-width: 500px;
    font-size: 12.5px;
    line-height: 1.45;
    color: var(--muted-text-color);
  }
  .open-row {
    margin-top: 4px;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .formats {
    font-size: 11px;
    color: var(--muted-text-color);
    letter-spacing: 0.03em;
  }
  .model-banner {
    width: 100%;
    box-sizing: border-box;
    margin-top: 8px;
    padding: 10px 12px;
    background: var(--live-surface);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    text-align: left;
    font-size: 11.5px;
  }
  .model-banner p {
    margin: 3px 0 0;
    color: var(--muted-text-color);
    line-height: 1.35;
  }
  .recent {
    width: 100%;
    margin-top: 8px;
    text-align: left;
  }
  .recent-title {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted-text-color);
    margin-bottom: 6px;
  }
  .recent-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-height: 180px;
    overflow-y: auto;
  }
  .recent-item {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 12px;
    padding: 6px 9px;
    background: var(--live-control);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    color: var(--live-fg);
    font: inherit;
    font-size: 12px;
    cursor: pointer;
    text-align: left;
  }
  .recent-item:hover {
    border-color: var(--live-on);
  }
  .r-name {
    font-weight: 600;
    white-space: nowrap;
  }
  .r-path {
    font-size: 11px;
    color: var(--muted-text-color);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .welcome-foot {
    font-size: 11px;
    color: var(--muted-text-color);
  }

  .toast {
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 90;
    display: flex;
    align-items: center;
    gap: 10px;
    max-width: 520px;
    padding: 9px 12px;
    background: var(--live-control);
    border: 1px solid var(--live-on);
    border-radius: 3px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
    font-size: 12px;
  }
  .toast.error {
    border-color: var(--live-alert);
  }
  .toast-text {
    line-height: 1.35;
  }
  .toast-btn {
    padding: 3px 8px;
    background: var(--live-on);
    color: var(--live-on-fg);
    border: none;
    border-radius: 2px;
    font: inherit;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
  }
  .toast-x {
    background: none;
    border: none;
    color: var(--muted-text-color);
    font-size: 16px;
    cursor: pointer;
    padding: 0 2px;
  }

  .progress-backdrop {
    position: fixed;
    inset: 0;
    z-index: 120;
    background: rgba(0, 0, 0, 0.55);
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .progress-card {
    width: 420px;
    max-width: calc(100vw - 40px);
    padding: 18px 20px;
    background: var(--live-surface);
    border: 1px solid var(--live-frame);
    border-radius: 3px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .p-title {
    font-size: 14px;
    font-weight: 600;
  }
  .p-text {
    font-size: 12px;
    color: var(--muted-text-color);
  }
  .p-bar {
    height: 8px;
    background: var(--live-control);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    overflow: hidden;
  }
  .p-fill {
    height: 100%;
    background: var(--live-on);
    transition: width 120ms ease-out;
  }
  .p-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .p-pct {
    font-size: 11px;
    color: var(--muted-text-color);
  }

  .drag-overlay {
    position: fixed;
    inset: 0;
    z-index: 150;
    background: rgba(0, 0, 0, 0.6);
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
  }
  .drag-box {
    padding: 28px 44px;
    background: var(--live-surface);
    border: 2px dashed var(--live-on);
    border-radius: 6px;
    font-size: 16px;
    font-weight: 600;
    color: var(--live-fg);
  }
</style>
