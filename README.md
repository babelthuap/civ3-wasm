# Civilization III WebAssembly Port

Run **Sid Meier's Civilization III: Conquests** directly in the browser via static recompilation to WebAssembly, with optional **[C3X](https://github.com/maxpetul/C3X)** integration (including a 297-option browser config UI).

See the "Quick Start" section to try it for yourself!

## Why?

It has long been my dream to play Civ 3 in the browser.

## But... _why?_

...

## Uh, ok. How?

I found that [sp00nznet/civ3](https://github.com/sp00nznet/civ3) had already handled the tricky decompilation bit. (Thank you!) It just needed some finagling to recompile it to Wasm and then wrap it in a web app. I used Google Antigravity with their Neon & Helium models to do this. Then I stayed up until 4am playing a Rome game I DO NOT REGRET MY LIFE CHOICES

![Rome - running in Chrome on MacOS](docs/screenshots/ROMA.jpg)

The rest of this README is written by AI.

## Overview

Built as a fork of [sp00nznet/civ3](https://github.com/sp00nznet/civ3), paired with [babelthuap/pcrecomp-wasm](https://github.com/babelthuap/pcrecomp-wasm) (a fork of [sp00nznet/pcrecomp](https://github.com/sp00nznet/pcrecomp)).

> **Bring your own game:** This repository contains **no** Civilization III game files, **no** lifted C code, **no** compiled `.wasm` binaries, and **no** redistributed maxpetul/C3X files. You supply your own legally owned Steam copy of *Civilization III Complete* (App ID `3910`). Everything derived from the game is built locally on your machine and never uploaded.

## Quick Start

You need a copy of *Sid Meier's Civilization III Complete* from Steam (App ID `3910`) installed or extracted on your machine. Setup tries to locate it in your Steam library automatically. If you have it installed in a custom location, specify that location via the `--game-dir` flag in the command below.

### Windows (includes C3X R28 by default)

```powershell
git clone https://github.com/babelthuap/civ3-wasm.git
cd civ3-wasm
.\Setup-Wasm.cmd
```

To build vanilla *Civ 3 Conquests* without C3X:

```powershell
.\Setup-Wasm.cmd --no-c3x
```

When setup finishes, launch the local server:

```powershell
.\dist\start.bat
```

Then open **http://127.0.0.1:8083** in a browser (**Chromium** recommended).

### Linux / macOS (vanilla by default)

```bash
git clone https://github.com/babelthuap/civ3-wasm.git
cd civ3-wasm
./setup-wasm.sh
```

Because C3X's static patcher uses Windows 32-bit `tcc.exe`, Linux/macOS defaults to vanilla *Civ 3 Conquests* (`--no-c3x`). If you have `wine` installed, pass `--c3x` to enable C3X R28:

```bash
./setup-wasm.sh --c3x
```

When setup finishes, launch the local server:

```bash
./dist/start.sh
```

Then open **http://127.0.0.1:8083** in a browser (**Chromium** recommended).

## What Setup Does Automatically

`Setup-Wasm.cmd` / `setup-wasm.sh` is idempotent (reruns skip finished steps) and strictly **read-only** on your Steam folder:

1. Checks required tools and, if any are missing, prompts you to install them automatically (`winget` on Windows, `brew` on macOS, or `apt`/`dnf`/`pacman` on Linux). Then creates a local `.venv` with `pefile` and `capstone`, installs/activates **Emscripten 4.0.6** (`./emsdk`), pre-warms ThinLTO ports (`freetype`, `sdl2_ttf-mt`), and clones `babelthuap/pcrecomp-wasm` into `work/pcrecomp-wasm` (unless already present beside the repo or passed via `--pcrecomp`).
2. Finds your Steam *Civilization III Complete* install automatically (or pass `--game-dir DIR`).
3. If C3X is enabled, shallow-clones `maxpetul/C3X` at pinned commit `52aaac6da2129793cee2959cb187e8a8b326f0c4`, applies [`patches/c3x-r28-wasm.patch`](patches/c3x-r28-wasm.patch), and runs C3X's headless static patcher on a working copy of `Civ3Conquests.exe`.
4. Rebases `jgl.dll` (`0x02200000`) and `sound.dll` (`0x02300000`), scans vtables, disassembles, and lifts the executable + both DLLs to C (`run_lift.py --all --drive32`).
5. Compiles `civ3_wasm.{js,wasm}` and `civ3_harness.{js,wasm}` with `-O3`, ThinLTO, `-msimd128`, and a fixed `512 MiB` Wasm memory (`build-wasm/`).
6. Transcodes unique `.bik` movies to VP9+Opus WebM (`web-assets/video/`) and packs game data into demand-paged HTTP-Range packs (`core.pack`, lazy `scenarios.pack`), external `.mp3` music, `manifest.json`, and `c3x_config_schema.json`.
7. Assembles a self-contained runtime bundle in **`dist/`** (only requires Node.js 18+ to serve).

### Setup Flags

| Flag | Description |
|---|---|
| `--game-dir DIR` | Path to your *Sid Meier's Civilization III Complete* folder (contains `Conquests/`). |
| `--no-c3x` | Build vanilla *Civ 3 Conquests* without C3X (default on Linux/macOS). |
| `--c3x` | Build with C3X R28 (default on Windows; requires `wine` on Linux/macOS). |
| `--pcrecomp DIR` | Use an existing checkout of `babelthuap/pcrecomp-wasm`. |
| `--emsdk DIR` | Use an existing Emscripten SDK (`4.0.6`) directory. |
| `--port N` | Default server port written into `dist/start.{bat,sh}` (default: `8083`). |
| `--force` | Rebuild every step from scratch. |
| `--yes` | Non-interactive mode (accept prompts automatically). |

### Prerequisites & Disk Space

- **Your Steam copy** of *Sid Meier's Civilization III Complete* (App ID `3910`). Retail disc executables are different builds and are not supported.
- **Disk space:** ~6–8 GB free during build (~1.6 GB final `dist/` bundle).
- **Build tools:** Python 3.10+, Git, CMake 3.20+, Ninja, Node.js 18+, FFmpeg + FFprobe (and `wine` only if using `--c3x` on Linux/macOS). Both `Setup-Wasm.cmd` and `setup-wasm.sh` detect missing tools and offer to install them automatically (via `winget` on Windows, `brew` on macOS, or `apt`/`dnf`/`pacman` on Linux).
- **Browser:** Chrome or Chromium **137+** (requires `SharedArrayBuffer` / COOP+COEP cross-origin isolation, Wasm tail-calls, Wasm exceptions, SIMD128, WebGL2, and OPFS). Always open via `http://127.0.0.1:8083` (not `file://` or a LAN IP).

## WebAssembly Features

- **WebGL2 renderer** with dirty-rect uploads, configurable scaling modes (AMD FSR 1.0, xBRZ, Sharp, Smooth, CRT, Nearest, Integer), fullscreen support (including `Escape` capture), and a launch-time resolution selector (default `1280x800`).
- **OPFS persistent storage** for saves, `conquests.ini`, and HTTP-Range block caching (plus in-browser Save Export / Import drawer).
- **Lazy scenario loading:** `scenarios.pack` (~140 MiB) is only fetched when you open *Conquests!*.
- **Out-of-heap media:** 54 `.mp3` music tracks streamed via HTML5 `<audio>` and all unique `.bik` movies transcoded to VP9+Opus WebM.
- **C3X Release 28 (when enabled):** Static exe patches, all 85 dynamic config/return-address hooks mapped into lifted C, native Wasm `TradeNetX`, and a searchable modal configuring all 297 C3X options across 12 sections (`custom.c3x_config.ini` Import/Export + `localStorage`).
- **In-game defaults:** Suede's recommended Preferences (all 5 unit animations ON, audio 100%, Fast scroll) applied once without overwriting customized preferences.

## Troubleshooting

- **Missing `SharedArrayBuffer` / `Isolated: false`:** Open `http://127.0.0.1:8083` (not `0.0.0.0` or a plain static server). `dist/serve.mjs` sets the required COOP/COEP headers and handles HTTP `Range` requests.
- **Build interrupted:** Re-run `.\Setup-Wasm.cmd` (or `./setup-wasm.sh`); completed steps are skipped. Check `setup-wasm.log` for full command output.
- **Switching between C3X and vanilla:** Re-run with `--no-c3x` or `--c3x`; setup detects the mode change (`work/.wasm_mode`) and automatically clears mode-specific artifacts.
- **Self-test harness:** Open `http://127.0.0.1:8083/?harness=1&autostart=1` to verify memory layout, VFS reads, OPFS round-trip, and WebGL2 font rendering (`[HARNESS PASS]`).

## Credits & License

- **Upstream static recompilation:** [sp00nznet/civ3](https://github.com/sp00nznet/civ3) and [sp00nznet/pcrecomp](https://github.com/sp00nznet/pcrecomp) (MIT).
- **C3X mod:** [maxpetul/C3X](https://github.com/maxpetul/C3X) — **not redistributed here**; fetched from upstream at build time and patched locally via `patches/c3x-r28-wasm.patch`.
- **This repository:** MIT for our own scripts, web shell, tools, patches, and documentation ([LICENSE](LICENSE)). *Civilization III* is © Firaxis Games / Take-Two Interactive; none of it is included here.
