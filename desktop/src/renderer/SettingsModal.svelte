<script lang="ts">
  import { TextButton } from "@patchbayhq/svelte";
  import type { SettingsState } from "../shared/ipc.js";

  interface Props {
    settings: SettingsState;
    busy?: boolean;
    onclose: () => void;
    onchoosefolder: (moveExisting: boolean) => void;
    onresetfolder: (moveExisting: boolean) => void;
    onopenfolder: () => void;
    onclearcache: () => void;
  }

  let {
    settings,
    busy = false,
    onclose,
    onchoosefolder,
    onresetfolder,
    onopenfolder,
    onclearcache,
  }: Props = $props();

  let moveExisting = $state(true);

  function formatBytes(bytes: number): string {
    if (bytes <= 0) return "0 MB";
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  const clearableBytes = $derived(settings.usage.cacheBytes + settings.usage.stemsBytes);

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
  <div class="modal" role="dialog" aria-modal="true" aria-label="Settings" onclick={(e) => e.stopPropagation()}>
    <div class="modal-head">
      <h2>Settings</h2>
      <button type="button" class="x" disabled={busy} onclick={onclose} aria-label="Close">×</button>
    </div>

    <div class="section">
      <div class="sec-head">
        <span class="sec-title">Cache &amp; Models Folder</span>
        <span class="badge" class:custom={settings.isCustom}>{settings.isCustom ? "Custom" : "Default"}</span>
      </div>
      <p class="desc">
        Stores cached song analyses, separated audition stems (up to 1.5 GB), and downloaded Structure AI models (~190 MB).
      </p>
      <div class="path-box" title={settings.cacheDir}>{settings.cacheDir}</div>

      <label class="check-row">
        <input type="checkbox" bind:checked={moveExisting} disabled={busy} />
        <span>Move existing cached analyses, stems, and AI models when changing folder</span>
      </label>

      <div class="btn-row">
        <TextButton
          labels={{ off: busy ? "Updating…" : "Choose Folder…", on: busy ? "Updating…" : "Choose Folder…" }}
          appearance="primary"
          disabled={busy}
          onValueChange={() => onchoosefolder(moveExisting)}
        />
        <TextButton
          labels={{ off: "Reset to Default", on: "Reset to Default" }}
          appearance="subtle"
          disabled={busy || !settings.isCustom}
          onValueChange={() => onresetfolder(moveExisting)}
        />
        <TextButton
          labels={{ off: "Open Folder", on: "Open Folder" }}
          appearance="subtle"
          disabled={busy}
          onValueChange={onopenfolder}
        />
      </div>
    </div>

    <div class="section">
      <div class="sec-title">Storage Usage</div>
      <div class="usage-grid">
        <div class="usage-item">
          <span class="u-label">Analysis Cache</span>
          <span class="u-val">{formatBytes(settings.usage.cacheBytes)}</span>
        </div>
        <div class="usage-item">
          <span class="u-label">Kept Stems</span>
          <span class="u-val">{formatBytes(settings.usage.stemsBytes)}</span>
        </div>
        <div class="usage-item">
          <span class="u-label">AI Models</span>
          <span class="u-val">{formatBytes(settings.usage.modelsBytes)}</span>
        </div>
        <div class="usage-item total">
          <span class="u-label">Total</span>
          <span class="u-val">{formatBytes(settings.usage.totalBytes)}</span>
        </div>
      </div>
      <div class="clear-row">
        <span class="desc">Clearing the cache removes cached analyses and audition stems but keeps downloaded AI models.</span>
        <TextButton
          labels={{ off: "Clear Cache", on: "Clear Cache" }}
          appearance="subtle"
          disabled={busy || clearableBytes === 0}
          onValueChange={onclearcache}
        />
      </div>
    </div>

    <div class="modal-foot">
      <TextButton labels={{ off: "Done", on: "Done" }} appearance="primary" disabled={busy} onValueChange={onclose} />
    </div>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 105;
    background: rgba(0, 0, 0, 0.55);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }
  .modal {
    width: 540px;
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
  .x:hover:not(:disabled) {
    background: var(--live-control);
  }
  .section {
    display: flex;
    flex-direction: column;
    gap: 9px;
    padding: 11px 12px;
    background: var(--live-area);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
  }
  .sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .sec-title {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--muted-text-color);
  }
  .badge {
    font-size: 10px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    padding: 1px 6px;
    border-radius: 2px;
    background: var(--live-control);
    border: 1px solid var(--live-frame);
    color: var(--muted-text-color);
  }
  .badge.custom {
    border-color: var(--live-on);
    color: var(--live-fg);
  }
  .desc {
    margin: 0;
    font-size: 11.5px;
    line-height: 1.4;
    color: var(--muted-text-color);
  }
  .path-box {
    padding: 7px 9px;
    background: var(--live-control);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    font-family: ui-monospace, Consolas, monospace;
    font-size: 11.5px;
    color: var(--live-fg);
    user-select: text;
    -webkit-user-select: text;
    overflow-wrap: anywhere;
  }
  .check-row {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    cursor: pointer;
    line-height: 1.35;
  }
  .check-row input {
    margin-top: 2px;
    accent-color: var(--live-on);
  }
  .btn-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }
  .usage-grid {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 8px;
  }
  .usage-item {
    padding: 7px 8px;
    background: var(--live-control);
    border: 1px solid var(--live-frame);
    border-radius: 2px;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }
  .usage-item.total {
    border-color: var(--live-on);
  }
  .u-label {
    font-size: 10.5px;
    color: var(--muted-text-color);
  }
  .u-val {
    font-size: 12.5px;
    font-weight: 600;
  }
  .clear-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-top: 2px;
  }
  .modal-foot {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
</style>
