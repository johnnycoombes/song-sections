# Song Sections — Standalone Windows App

[![Support me on Ko-fi](https://img.shields.io/badge/Ko--fi-Support%20me-FF5E5B?logo=ko-fi&logoColor=white)](https://ko-fi.com/johnnycoombes)

A standalone Windows x64 desktop app that finds the sections of any song — cue points, 4-stem separation, named sections, repeating stem patterns, and musical keys — and exports sample-accurate WAV slices, separated stems, and DAW marker/region files. **No Ableton Live installation required.**

Built on the open-source (MIT) **Song Sections** engine and UI by Matt Jackson ([Surreal Machines](https://surrealmachines.com)), packaged as an independent Electron desktop app. Not made or supported by Ableton.

## Download (Windows x64)

Prebuilt Windows x64 binaries are built automatically via GitHub Actions:

1. Open [Actions → Build Standalone Windows App](https://github.com/johnnycoombes/song-sections/actions/workflows/build-windows.yml) and click the latest passing run.
2. Scroll to **Artifacts** at the bottom of the page and download either:
   - **`Song-Sections-Windows-x64-Installer`** — contains `Song-Sections-Setup-1.0.7-win-x64.exe` (NSIS installer with Start Menu/Desktop shortcuts and audio file associations).
   - **`Song-Sections-Windows-x64-Portable-Zip`** — portable `.zip` archive; extract anywhere and run `Song Sections.exe`.

> **Windows SmartScreen note:** Because the `.exe` is unsigned, Windows may display *"Windows protected your PC"* on first launch. Click **More info → Run anyway** to start the app.

## Features

### Open Any Audio File
- Drag and drop an audio file onto the window, click **Open Audio File…** (`Ctrl+O`), pick from **Recent Files**, or open a file directly with `Song Sections.exe` via Windows file associations.
- **Supported formats:** `WAV`, `AIF`, `AIFF`, and `AIFC` are read natively when they contain uncompressed PCM; `MP3`, `FLAC`, `OGG`, `Opus`, `M4A`, `AAC`, `WMA`, `WebM`, and `MP4` are decoded automatically in-app via bundled FFmpeg (with a Web Audio API fallback).

### Two Analysis Modes
- **Cue points** (fast DSP novelty analysis, engine `cue-dsp-1`): runs in seconds completely offline. Adjust the **Granularity** slider for fewer or more sections, drag/nudge/add/delete boundaries, color sections, and audition playback immediately.
- **Structure** (AI stem separation + named sections + beat/downbeat tracking + repeating patterns):
  - Separates the song into 4 stems (`drums`, `bass`, `vocals`, `other`) using **HT Demucs** via CPU ONNX Runtime (`win32-x64`).
  - Finds beats, downbeats, BPM, section boundaries, and functional section names (for example `A′ - chorus`, `B - verse`) using an 8-fold **allin1** ensemble.
  - Builds interactive per-stem **Pattern lanes** (`1`, `1′`, `2`, and rests) with individual stem cell auditioning and a **Patterns** slider.
  - Automatically starts in the background while you review Cue points (once models are installed and the track is at most 476 seconds / 7 min 56 s — `STRUCTURE_WARN_SEC`, the length whose Structure estimate is 3 minutes). Longer tracks can still run Structure on demand, up to 30 minutes (`STRUCTURE_MAX_SEC`). Analyses, keys, patterns, and kept stems are cached in `%APPDATA%\Song Sections\` so reopening a song is instant.

### Musical Key Detection
- Detects the overall musical key of the song and the key of every section (using the harmonic `bass + other + vocals` stems in Structure mode when available, or the mix in Cue mode).
- Unsure keys are marked with `?` in the UI and omitted from exported filenames.
- Toggle **Key in names** in the right-click menu or Export dialog to include sure keys (for example `02 - B - chorus - Dm.wav`) in exported audio and marker names (never appended to drums).

### Interactive Editing
- **Play / audition:** click a section band to play the mix, or click any stem lane cell to solo-audition that stem slice.
- **Adjust boundaries:** drag handles (hold `Ctrl` to bypass snapping), click a handle and press `←` / `→` (`Shift` for a bar) to nudge, double-click the waveform to add a cut, or double-click a handle / press `Delete` to remove it.
- **Rename & color:** double-click a band (or right-click a band or pattern cell and click its title) to rename; pick custom color swatches or **Auto** from the right-click menu.
- **Zoom & reset:** `Ctrl`-scroll or pinch to zoom; double-click any slider to reset it to its default.

### Beatgrid Editor & Metronome (`Ctrl+B`)
- Click **Beatgrid & Click…** in the top bar (or **Tools → Beatgrid Editor & Metronome…** / `Ctrl+B`) to audition and refine the track's beatgrid before exporting.
- **Web Audio Lookahead Metronome & 4-Bar Loop:** toggle the DJ cue click (`M`) with independent Click/Track volume sliders and a 4-bar audition loop (`L`).
- **Interactive Per-Bar Warping & Global Controls:** drag any amber bar downbeat pin in the top ruler to warp adjacent bars live, press `W` to warp the nearest bar downbeat to the playhead, `Shift+Drag` the waveform to slip the grid, nudge phase (`±1ms` / `±10ms`), adjust BPM (`±0.01`, `±0.1`, `±1`, `½×`, `2×`, or **Tap Tempo**), set Beat 1 at the playhead, switch between **Bar-Warp** and **Constant** modes, and Undo/Redo (`Ctrl+Z` / `Ctrl+Y`).
- **Flows directly into exports:** clicking **Apply Beatgrid** updates section snapping, **Ableton Live `.als` `<WarpMarkers>`**, **Rekordbox XML `<TEMPO>`**, and **Rekordbox `PSSI` phrase alignment**.

### Export Suite (Ableton Live, WAV Slices, Stems & DAW/DJ Markers)

Click **Export Ableton (.als)…** (`Ctrl+Shift+A`) or **Export…** (`Ctrl+E`) to export into Ableton Live or a batch folder:

- **Ableton Live Set (`.als`)** — creates a self-contained `<Track Name> Project/` folder (`<Track Name>.als`, `Ableton Project Info/`, and `Samples/Imported/*.wav`) ready to open directly in **Ableton Live 12** or **Ableton Live 11+**:
  - Sets master tempo (`BPM`), builds beat-warped audio clips (Full Mix and/or 4 separated Stems — `Drums` [Beats], `Bass` [Complex], `Vocals` [Complex Pro], `Other` [Complex]), and maps section colors to Live's 70-color palette.
  - Supports **Arrangement + Session Scenes**, **Arrangement & Locators Only**, or **Session View Scenes Only** (Arrangement locators at every section boundary + loop-ready Session clips referencing the same full WAVs with zero duplicated slice files).
- **Mix WAV slices** — sample-accurate PCM WAVs cut at your edited sections (or cut by the active **Slice by** stem pattern lane).
- **Full separated stems** — full-length 44.1 kHz stereo `drums.wav`, `bass.wav`, `vocals.wav`, and `other.wav`.
- **Per-stem pattern WAV slices** — each stem sliced at its own pattern lane cuts into `slices/<stem>/`.
- **DAW & DJ marker / cue files** (also accessible via **Export Markers…** / `Ctrl+Shift+M`):
  - **Rekordbox 7 XML** (`.rekordbox.xml`) — Memory Cues for all sections, colored Hot Cues A–H for the first 8 sections, beatgrid (`TEMPO`), musical key (`Tonality`), and a `Song Sections` playlist ready to import via Rekordbox's `rekordbox xml` sidebar.
  - **CSV** (`.sections.csv`) — index, label, start/end/duration in seconds and `MM:SS.mmm`, key, and hex color.
  - **JSON** (`.sections.json`) — full structured metadata including BPM, beats, downbeats, keys, sections, and per-stem pattern slices.
  - **Audacity Labels** (`.audacity.txt`) — tab-separated region labels importable directly into Audacity.
  - **REAPER Regions** (`.reaper.csv`) — Region/Marker Manager CSV with region IDs and colors.
  - **CUE Sheet** (`.cue`) — standard audio CUE sheet with track indices.
- **Direct Rekordbox 7 Song Structure (Phrase Bar · PSSI)** — in the Export / Export Markers dialog, inspects your local Rekordbox 6/7 `master.db` **strictly read-only** via `rbox-js` (with a `USBANLZ` fallback for standalone USB exports) to locate the track's exact `ANLZ0000.EXT` and `PQTZ` beatgrid, previews existing vs. planned Mid (`Intro / Verse 1–6 / Bridge / Chorus / Outro`) or High/Club (`Intro / Up / Down / Chorus / Outro`) phrases, guards against writing while Rekordbox is open, and only modifies `ANLZ0000.EXT` (with an automatic `.bak` backup) once you explicitly confirm **Commit**. *(Close Rekordbox 7 before committing, then reopen to see the updated Phrase Bar.)*
- **Rekordbox 7 Library & Playlist Browser** (`Ctrl+L` or **Rekordbox 7 Library…**) — opens your local Rekordbox 6/7 `master.db` **strictly read-only** (`OpenMode.ReadOnly`) to browse playlists and folders, search by title/artist/album/genre/key/BPM, inspect existing Rekordbox `PSSI` phrases and Hot/Memory Cues, and double-click any local track to open & analyze it in Song Sections.

You can also **right-click** any section band or stem pattern cell for one-click exports:
- **Export this section / slice as WAV…**
- **Export all `<source>` sections / patterns as WAVs…**
- **Export full `<source>` as WAV…**
- **Export all stems & markers…**

## Settings & Cache Folder

Click **Settings…** in the top bar (or **File → Settings…** / `Ctrl+,`) to:

- **Choose a custom Cache & Models Folder** (for example, on a secondary drive) for cached analyses, kept audition stems (up to 1.5 GB), and downloaded Structure AI models (~190 MB).
- Optionally **move existing cached data and AI models** automatically when switching folders, or reset back to the default `%APPDATA%\Song Sections\` location.
- View live disk usage broken down by Analysis Cache, Kept Stems, and AI Models, open the active folder in Windows Explorer, or clear cached analyses and stems without removing downloaded AI models.

## Structure Models

Nothing is downloaded until you agree. Clicking **Structure** (or **Download AI Models** on the welcome screen / top bar) downloads the authors' original open-source checkpoints from Hugging Face at pinned revisions (~95 MB total), verifies every file's size and SHA-256 (resuming interrupted downloads), builds the ONNX model store (~190 MB on disk) in `<Cache Folder>\models\allin1-htdemucs-hf-v1\` (default `%APPDATA%\Song Sections\`), and deletes the temporary downloads:

- **allin1** by Taejun Kim (MIT): the 8 `harmonix-fold*.pth` checkpoints of `taejunkim/allinone`
- **HT Demucs** by Meta (Alexandre Défossez): `955717e8.safetensors` of `adefossez/HTDemucs`

The app ships only the weightless ONNX graphs and `weightmap.json` (`models/`).

## Building from Source (Windows)

Building the standalone desktop app requires **Node.js 22+** and uses only open-source dependencies (no Ableton Extensions SDK required):

```powershell
cd desktop
npm install
npm run typecheck
npm test
npm run dist:win
```

Outputs are written to `desktop/release/`:
- `Song-Sections-Setup-1.0.7-win-x64.exe` (NSIS installer)
- `Song Sections-1.0.7-win.zip` (portable unpacked archive)

To run locally in development:

```powershell
cd desktop
npm install
npm start
```

### Project Layout

- `desktop/` — Standalone Electron Windows app:
  - `desktop/src/main/` — Electron main process, session manager, FFmpeg/WebAudio decoder, local media server, recent files store
  - `desktop/src/preload/` — `contextIsolation` preload IPC bridge
  - `desktop/src/renderer/` — Svelte 5 desktop shell (`DesktopApp.svelte`) and batch export dialog (`ExportModal.svelte`)
  - `desktop/src/export/` — WAV slice/stem exporter, DAW marker formatters, Windows-safe naming, and Vitest test suite
  - `desktop/build.ts` — 3-pass esbuild bundler (Svelte renderer, main/preload, CPU-only ONNX Runtime + FFmpeg staging)
- `src/` — Shared Song Sections DSP, ONNX Structure engine, pattern detector, key detector, and Svelte 5 timeline/stem-lane components
- `models/` — Weightless ONNX model graphs and `weightmap.json`
- `.github/workflows/build-windows.yml` — Automated `windows-latest` CI build, verification, and artifact upload workflow

## Original Ableton Live Extension

This repository is forked from [SurrealMachines/song-sections](https://github.com/SurrealMachines/song-sections), and the original Ableton Live 12 extension code remains intact in `src/` and root `package.json`. If you want the `.ablx` Ableton Live extension instead of the standalone Windows app, download it from [surrealmachines.com/song-sections](https://www.surrealmachines.com/song-sections/) or [upstream Releases](https://github.com/SurrealMachines/song-sections/releases).

## Support

If this app is useful to you, you can support its development on Ko-fi: [ko-fi.com/johnnycoombes](https://ko-fi.com/johnnycoombes) ☕

## License

The core Song Sections codebase (forked from `SurrealMachines/song-sections`) is MIT-licensed: see [LICENSE](LICENSE) (Copyright (c) 2026 Matt Jackson - Surreal Machines). The standalone Windows desktop build in `desktop/` bundles [`rbox-js`](https://github.com/dylanljones/rbox) (`GPL-3.0-only`, see [licenses/rbox-GPL-3.0.txt](licenses/rbox-GPL-3.0.txt)), so distributed standalone builds that include `rbox-js` are licensed under **GPL-3.0-only**. It also builds on allin1 (MIT), HT Demucs (MIT code), madmom, Meyda, fft.js, ONNX Runtime, Electron, and FFmpeg supplied by [`ffmpeg-static`](https://github.com/eugeneware/ffmpeg-static) (the Windows x64 binary is a gyan.dev essentials build licensed under GPL v3; see [licenses/ffmpeg-static.txt](licenses/ffmpeg-static.txt)). Third-party notices are in [licenses/](licenses/) and ship in the packaged app. Model weights are not included in this repository and are downloaded from Hugging Face on user consent under their respective licenses.
