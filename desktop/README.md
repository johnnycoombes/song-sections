# Song Sections — Standalone Windows App

Standalone Windows x64 desktop application wrapping the **Song Sections** audio analysis engine, Svelte 5 timeline & stem lanes UI, HT Demucs 4-stem separator, allin1 section & beat tracker, pattern lane detector, and musical key detector — no Ableton Live required.

## Features

- **Drag & Drop or Open Any Audio File**: Supports `WAV`, `AIF`, `AIFF` & `AIFC` natively when they contain uncompressed PCM, plus `MP3`, `FLAC`, `OGG`, `Opus`, `M4A`, `AAC`, `WMA`, `WebM`, and `MP4` decoded automatically in-app.
- **Cue Points Mode**: Fast DSP novelty section detection with interactive granularity slider, handle dragging, beat/bar nudging, renaming, coloring, zooming, and instant audio playback.
- **Structure Mode (AI Stems + Named Sections + Patterns)**:
  - 4-stem separation via **HT Demucs** (`drums`, `bass`, `vocals`, `other`) using CPU ONNX Runtime (`win32-x64`).
  - Named section boundaries, beat/downbeat tracking, BPM detection, and repeating section letters via **allin1** (8-fold ensemble).
  - Interactive per-stem repeating **pattern lanes** (`1`, `1′`, `2`, rests) with individual stem cell auditioning.
  - Musical **key detection** per song and per section.
  - Downloads open-source model weights (~95 MB from Hugging Face, SHA-256 verified) on first consent into `<Cache Folder>\models\allin1-htdemucs-hf-v1\` (default cache folder `%APPDATA%\Song Sections\`).
- **Full Export Suite**:
  - **WAV Slices**: Sample-accurate section slices or stem pattern slices (`01 - A - intro - Dm.wav`, etc.).
  - **Full Separated Stems**: Export full `drums.wav`, `bass.wav`, `vocals.wav`, `other.wav`.
  - **DAW Marker & Region Files**: Export `CSV`, `JSON`, **Audacity** region labels (`.txt`), **REAPER** regions (`.csv`), and **CUE** sheets (`.cue`).
  - Right-click any section band or stem lane cell for quick single-slice, all-slices, or full-stem exports.

## Building on Windows

Requires **Node.js 22+**:

```powershell
cd desktop
npm install
npm run test
npm run dist:win
```

Packaged outputs are written to `desktop/release/`:
- `Song-Sections-Setup-1.0.7-win-x64.exe` (NSIS installer)
- `Song Sections-1.0.7-win.zip` (portable unpacked zip archive — extract and run `Song Sections.exe`)

## Running in Development

```powershell
cd desktop
npm install
npm start
```

## License

The standalone Windows build is licensed under **GPL-3.0-only** because it bundles `rbox-js` (GPL-3.0-only) and a GPL FFmpeg binary from `ffmpeg-static`. The core Song Sections engine remains MIT-licensed; see the root [LICENSE](../LICENSE) and [README](../README.md#license). Third-party notices are in [licenses/](../licenses/).
