#!/usr/bin/env bash
# One-command setup for Civilization III: Conquests (WebAssembly) on Linux/macOS.
#
# Usage:
#   ./setup-wasm.sh                    # Vanilla Civ 3 Conquests (default on Linux/macOS)
#   ./setup-wasm.sh --c3x              # Enable C3X R28 (requires wine)
#   ./setup-wasm.sh --game-dir DIR     # Specify Steam Civ 3 Complete directory
#   ./setup-wasm.sh --force            # Rebuild every step from scratch
#   ./setup-wasm.sh --yes              # Non-interactive
#
# Your Steam install directory is strictly read-only.
set -euo pipefail

ENABLE_C3X=0
FORCE=0
YES=0
GAME_ARG=""
PCRECOMP_ARG=""
EMSDK_ARG=""
PORT=8083

while [ $# -gt 0 ]; do
  case "$1" in
    --c3x)       ENABLE_C3X=1 ;;
    --no-c3x)    ENABLE_C3X=0 ;;
    --force)     FORCE=1 ;;
    --yes|-y)    YES=1 ;;
    --game-dir)  GAME_ARG="$2"; shift ;;
    --game-dir=*) GAME_ARG="${1#*=}" ;;
    --pcrecomp)  PCRECOMP_ARG="$2"; shift ;;
    --pcrecomp=*) PCRECOMP_ARG="${1#*=}" ;;
    --emsdk)     EMSDK_ARG="$2"; shift ;;
    --emsdk=*)   EMSDK_ARG="${1#*=}" ;;
    --port)      PORT="$2"; shift ;;
    --port=*)    PORT="${1#*=}" ;;
    --help|-h)
      echo "Usage: ./setup-wasm.sh [--c3x|--no-c3x] [--game-dir DIR] [--pcrecomp DIR] [--emsdk DIR] [--port N] [--force] [--yes]"
      exit 0
      ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

MODE="vanilla"
[ "$ENABLE_C3X" -eq 1 ] && MODE="c3x"

C3X_COMMIT="52aaac6da2129793cee2959cb187e8a8b326f0c4"
EMSDK_VER="4.0.6"
PCRECOMP_URL="https://github.com/babelthuap/pcrecomp-wasm.git"
C3X_URL="https://github.com/maxpetul/C3X.git"

ROOT="$(cd "$(dirname "$0")" && pwd)"
PARENT="$(cd "$ROOT/.." && pwd)"
WORK_DIR="$ROOT/work"
LOG="$ROOT/setup-wasm.log"
mkdir -p "$WORK_DIR"

say()  { printf '%s\n' "$*" | tee -a "$LOG"; }
step() { printf '\n\033[36m[%d/7] %s\033[0m\n' "$1" "$2" | tee -a "$LOG"; }
fail() { printf '\n\033[31mSetup stopped: %s\033[0m\n' "$*" | tee -a "$LOG" >&2; echo "Details in $LOG" >&2; exit 1; }
run() {
  local what="$1"; shift
  say "  $what..."
  echo "> $*" >> "$LOG"
  "$@" >> "$LOG" 2>&1 || fail "$what failed (see $LOG)"
}

echo "==== setup-wasm $(date -Iseconds) mode=$MODE" >> "$LOG"
say "Civilization III: Conquests - WebAssembly Setup ($MODE mode)"

# ---------------------------------------------------------------- 1. tools
step 1 "Checking tools, Emscripten $EMSDK_VER, and pcrecomp-wasm"

ask_yn() {
  local prompt="$1"
  if [ "$YES" -eq 1 ]; then
    say "$prompt y"
    return 0
  fi
  local ans=""
  read -r -p "$prompt (y/n) " ans
  case "$ans" in
    n|N|no|NO) return 1 ;;
    *) return 0 ;;
  esac
}

add_missing() {
  local item="$1"
  local existing
  for existing in "${missing[@]+"${missing[@]}"}"; do
    [ "$existing" = "$item" ] && return 0
  done
  missing+=("$item")
}

check_missing_tools() {
  missing=()
  for cmd in git cmake ninja; do
    command -v "$cmd" >/dev/null 2>&1 || add_missing "$cmd"
  done
  if ! command -v python3 >/dev/null 2>&1; then
    add_missing "python3"
  elif [ "$(python3 -c 'import sys; print(1 if sys.version_info >= (3,10) else 0)')" != "1" ]; then
    add_missing "python3"
  elif ! python3 -c 'import venv, ensurepip' >/dev/null 2>&1; then
    add_missing "python3-venv"
  fi
  if ! command -v node >/dev/null 2>&1; then
    add_missing "node"
  elif [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
    add_missing "node"
  fi
  if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
    add_missing "ffmpeg"
  fi
  if [ "$ENABLE_C3X" -eq 1 ]; then
    command -v wine >/dev/null 2>&1 || add_missing "wine"
  fi
}

detect_pkg_mgr() {
  if command -v brew >/dev/null 2>&1; then
    echo "brew"
  elif command -v apt-get >/dev/null 2>&1; then
    echo "apt-get"
  elif command -v dnf >/dev/null 2>&1; then
    echo "dnf"
  elif command -v pacman >/dev/null 2>&1; then
    echo "pacman"
  else
    echo ""
  fi
}

install_missing_tools() {
  local pm="$1"
  local pkgs=()
  local casks=()
  local sudo_cmd=()
  if [ "$pm" != "brew" ] && [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
    sudo_cmd=(sudo)
  fi

  local tool
  for tool in "${missing[@]}"; do
    case "$pm:$tool" in
      brew:python3)       pkgs+=("python@3.12") ;;
      brew:python3-venv)  pkgs+=("python@3.12") ;;
      brew:wine)          casks+=("wine-stable") ;;
      brew:*)             pkgs+=("$tool") ;;
      apt-get:ninja)      pkgs+=("ninja-build") ;;
      apt-get:node)       pkgs+=("nodejs") ;;
      apt-get:*)          pkgs+=("$tool") ;;
      dnf:ninja)          pkgs+=("ninja-build") ;;
      dnf:node)           pkgs+=("nodejs") ;;
      dnf:python3-venv)   pkgs+=("python3") ;;
      dnf:*)              pkgs+=("$tool") ;;
      pacman:node)        pkgs+=("nodejs") ;;
      pacman:python3)     pkgs+=("python") ;;
      pacman:python3-venv) pkgs+=("python") ;;
      pacman:*)           pkgs+=("$tool") ;;
    esac
  done

  if [ "$pm" = "brew" ]; then
    if [ "${#pkgs[@]}" -gt 0 ]; then
      echo "> brew install ${pkgs[*]}" >> "$LOG"
      brew install "${pkgs[@]}" || fail "brew install ${pkgs[*]} failed (see $LOG)"
    fi
    if [ "${#casks[@]}" -gt 0 ]; then
      echo "> brew install --cask ${casks[*]}" >> "$LOG"
      brew install --cask "${casks[@]}" || fail "brew install --cask ${casks[*]} failed (see $LOG)"
    fi
  elif [ "$pm" = "apt-get" ]; then
    echo "> ${sudo_cmd[*]} apt-get update && ${sudo_cmd[*]} apt-get install -y ${pkgs[*]}" >> "$LOG"
    "${sudo_cmd[@]}" apt-get update || fail "apt-get update failed"
    "${sudo_cmd[@]}" apt-get install -y "${pkgs[@]}" || fail "apt-get install failed"
  elif [ "$pm" = "dnf" ]; then
    echo "> ${sudo_cmd[*]} dnf install -y ${pkgs[*]}" >> "$LOG"
    "${sudo_cmd[@]}" dnf install -y "${pkgs[@]}" || fail "dnf install failed"
  elif [ "$pm" = "pacman" ]; then
    echo "> ${sudo_cmd[*]} pacman -Sy --needed ${pkgs[*]}" >> "$LOG"
    "${sudo_cmd[@]}" pacman -Sy --needed "${pkgs[@]}" || fail "pacman install failed"
  fi
}

check_missing_tools
if [ "${#missing[@]}" -gt 0 ]; then
  missing_csv="$(IFS=', '; echo "${missing[*]}")"
  say "  Missing required tools: $missing_csv"
  PM="$(detect_pkg_mgr)"
  if [ -z "$PM" ]; then
    fail "Missing required tools: $missing_csv. Install them with your package manager and re-run ./setup-wasm.sh."
  fi
  if ! ask_yn "  Install required tools $missing_csv using $PM?"; then
    fail "Missing required tools: $missing_csv. Install them and re-run ./setup-wasm.sh."
  fi
  install_missing_tools "$PM"
  hash -r
  check_missing_tools
  if [ "${#missing[@]}" -gt 0 ]; then
    missing_csv="$(IFS=', '; echo "${missing[*]}")"
    fail "Required tools are still missing or too old: $missing_csv. Open a new terminal or install them manually, then re-run ./setup-wasm.sh."
  fi
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 18 ] || fail "Node.js 18+ required (found $(node -v))."
say "  Node.js: $(node -v)"

PY_VER_OK="$(python3 -c 'import sys; print(1 if sys.version_info >= (3,10) else 0)')"
[ "$PY_VER_OK" = "1" ] || fail "Python 3.10+ required (found $(python3 --version))."

VENV_DIR="$ROOT/.venv"
VENV_PY="$VENV_DIR/bin/python"
if [ ! -x "$VENV_PY" ]; then
  run "Creating Python venv (.venv)" python3 -m venv "$VENV_DIR"
fi
if ! "$VENV_PY" -c 'import pefile, capstone' >/dev/null 2>&1; then
  run "Installing pefile and capstone in .venv" "$VENV_PY" -m pip install --upgrade pefile capstone
fi
say "  Venv Python: $VENV_PY"

EMSDK_DIR=""
for cand in "$EMSDK_ARG" "${EMSDK:-}" "$ROOT/emsdk" "$PARENT/emsdk"; do
  if [ -n "$cand" ] && [ -f "$cand/emsdk_env.sh" ]; then
    EMSDK_DIR="$(cd "$cand" && pwd)"
    break
  fi
done
if [ -z "$EMSDK_DIR" ]; then
  EMSDK_DIR="$ROOT/emsdk"
  if [ ! -x "$EMSDK_DIR/emsdk" ]; then
    run "Cloning emsdk" git clone --depth 1 https://github.com/emscripten-core/emsdk.git "$EMSDK_DIR"
  fi
  run "Installing Emscripten $EMSDK_VER" "$EMSDK_DIR/emsdk" install "$EMSDK_VER"
  run "Activating Emscripten $EMSDK_VER" "$EMSDK_DIR/emsdk" activate "$EMSDK_VER"
fi
# shellcheck disable=SC1091
source "$EMSDK_DIR/emsdk_env.sh" >> "$LOG" 2>&1
say "  Emscripten: $EMSDK_DIR"
run "Pre-warming ThinLTO ports (freetype, sdl2_ttf-mt)" embuilder build freetype sdl2_ttf-mt --lto=thin

PCRECOMP_DIR=""
has_pcrecomp_hooks() {
  local d="$1"
  [ -n "$d" ] && [ -f "$d/runtime/win32hle/win32hle.h" ] && grep -q 'hle_dsound_ext_ctl' "$d/runtime/win32hle/win32hle.h"
}
for cand in "$PCRECOMP_ARG" "${PCRECOMP:-}" "$PARENT/pcrecomp-wasm" "$WORK_DIR/pcrecomp-wasm" "$PARENT/pcrecomp"; do
  if has_pcrecomp_hooks "$cand"; then
    PCRECOMP_DIR="$(cd "$cand" && pwd)"
    break
  fi
done
if [ -z "$PCRECOMP_DIR" ]; then
  PCRECOMP_DIR="$WORK_DIR/pcrecomp-wasm"
  run "Cloning pcrecomp-wasm" git clone --depth 1 --branch main "$PCRECOMP_URL" "$PCRECOMP_DIR"
fi
has_pcrecomp_hooks "$PCRECOMP_DIR" || fail "pcrecomp at $PCRECOMP_DIR is missing the generic host hooks (hle_dsound_ext_ctl in runtime/win32hle/win32hle.h)."
export PCRECOMP="$PCRECOMP_DIR"
TOOLS_DIR="$PCRECOMP_DIR/tools"
say "  pcrecomp-wasm: $PCRECOMP_DIR"

# ---------------------------------------------------------------- 2. find game
step 2 "Locating Civilization III Complete (read-only)"

is_install() {
  local d="$1"
  [ -n "$d" ] &&
    [ -f "$d/Conquests/Civ3Conquests.exe" ] &&
    [ -f "$d/Conquests/jgl.dll" ] &&
    [ -f "$d/Conquests/sound.dll" ] &&
    [ -f "$d/Conquests/LSANS.TTF" ]
}

find_steam() {
  local steam_roots=(
    "$HOME/.steam/steam"
    "$HOME/.local/share/Steam"
    "$HOME/.var/app/com.valvesoftware.Steam/.local/share/Steam"
    "$HOME/Library/Application Support/Steam"
  )
  for r in "${steam_roots[@]}"; do
    local vdf="$r/steamapps/libraryfolders.vdf"
    local c="$r/steamapps/common/Sid Meier's Civilization III Complete"
    if is_install "$c"; then echo "$c"; return 0; fi
    if [ -f "$vdf" ]; then
      while IFS= read -r lib; do
        lib="${lib//\\\\/\\}"
        c="$lib/steamapps/common/Sid Meier's Civilization III Complete"
        if is_install "$c"; then echo "$c"; return 0; fi
      done < <(sed -n 's/.*"path"[[:space:]]*"\([^"]*\)".*/\1/p' "$vdf")
    fi
  done
  return 1
}

GAME_DIR="$GAME_ARG"
if [ -n "$GAME_DIR" ]; then
  is_install "$GAME_DIR" || fail "Invalid --game-dir: $GAME_DIR (missing Conquests/{Civ3Conquests.exe,jgl.dll,sound.dll,LSANS.TTF})"
else
  GAME_DIR="$(find_steam || true)"
fi
if [ -z "$GAME_DIR" ] && [ "$YES" -eq 0 ]; then
  read -r -p "  Enter your Civilization III Complete folder (contains Conquests/): " GAME_DIR
fi
is_install "$GAME_DIR" || fail "Civilization III Complete not found. Pass --game-dir DIR."
GAME_DIR="$(cd "$GAME_DIR" && pwd)"
say "  Game dir: $GAME_DIR"

MODE_FILE="$WORK_DIR/.wasm_mode"
PREV_MODE=""
[ -f "$MODE_FILE" ] && PREV_MODE="$(tr -d '[:space:]' < "$MODE_FILE")"
if [ -n "$PREV_MODE" ] && [ "$PREV_MODE" != "$MODE" ]; then
  say "  Build mode changed ($PREV_MODE -> $MODE); clearing mode-specific build outputs..."
  rm -rf "$WORK_DIR/Civ3Conquests.exe" "$WORK_DIR/c3x_lift_meta.json" \
         "$WORK_DIR/functions.json" "$WORK_DIR/vtable_seeds.json" \
         "$ROOT/src/recomp/gen" "$ROOT/build-wasm" \
         "$ROOT/web-assets/manifest.json" "$ROOT/web-assets/c3x_config_schema.json" \
         "$ROOT/dist/build" "$ROOT/dist/assets/manifest.json" "$ROOT/dist/assets/c3x_config_schema.json"
fi

# ---------------------------------------------------------------- 3. prepare exe
step 3 "Preparing work/Civ3Conquests.exe ($MODE mode)"

WORK_EXE="$WORK_DIR/Civ3Conquests.exe"
META_JSON="$WORK_DIR/c3x_lift_meta.json"
C3X_DIR="$WORK_DIR/c3x"
C3X_STAGE="$WORK_DIR/c3x-stage"
PATCH_FILE="$ROOT/patches/c3x-r28-wasm.patch"

if [ "$ENABLE_C3X" -eq 1 ]; then
  [ -f "$PATCH_FILE" ] || fail "Missing patch file: $PATCH_FILE"
  if [ ! -d "$C3X_DIR/.git" ]; then
    rm -rf "$C3X_DIR"
    run "Cloning maxpetul/C3X (sparse)" git clone -c core.autocrlf=false --filter=blob:none --no-checkout "$C3X_URL" "$C3X_DIR"
    run "Configuring C3X sparse checkout" git -C "$C3X_DIR" sparse-checkout set --no-cone \
      /source/ /tcc/ /lend/ "/Trade Net X/" /Art/ /Text/ \
      /default.c3x_config.ini /default.districts_config.txt \
      /default.districts_natural_wonders_config.txt \
      /default.districts_wonders_config.txt /default.tile_animations.txt
    if ! git -C "$C3X_DIR" cat-file -e "$C3X_COMMIT^{commit}" >/dev/null 2>&1; then
      run "Fetching pinned C3X commit" git -C "$C3X_DIR" fetch --depth 1 origin "$C3X_COMMIT"
    fi
    run "Checking out pinned C3X commit" git -C "$C3X_DIR" checkout --detach "$C3X_COMMIT"
  fi
  if ! git -C "$C3X_DIR" apply --reverse --check --whitespace=nowarn "$PATCH_FILE" >/dev/null 2>&1; then
    run "Applying patches/c3x-r28-wasm.patch" git -C "$C3X_DIR" apply --whitespace=nowarn "$PATCH_FILE"
  else
    say "  C3X patch already applied."
  fi
  if [ ! -f "$WORK_EXE" ] || [ ! -f "$META_JSON" ] || [ "$FORCE" -eq 1 ]; then
    rm -rf "$C3X_STAGE"
    mkdir -p "$C3X_STAGE/Conquests/C3X"
    cp "$GAME_DIR/Conquests/Civ3Conquests.exe" "$C3X_STAGE/Conquests/Civ3Conquests.exe"
    tar -C "$C3X_DIR" --exclude=.git -cf - . | tar -C "$C3X_STAGE/Conquests/C3X" -xf -
    [ -f "$C3X_STAGE/Conquests/C3X/tcc/libtcc.dll" ] && cp "$C3X_STAGE/Conquests/C3X/tcc/libtcc.dll" "$C3X_STAGE/Conquests/libtcc.dll"
    say "  Running headless C3X static patcher via Wine..."
    (
      cd "$C3X_STAGE/Conquests/C3X"
      WINEPATH="$(winepath -w "$C3X_STAGE/Conquests/C3X/tcc" 2>/dev/null || echo '')" \
        wine tcc/tcc.exe -m32 -Wl,-nostdlib -g -lmsvcrt -luser32 -lkernel32 -DC3X_INSTALL -DC3X_HEADLESS_INSTALL source/ep.c -o temp_c3x.exe >> "$LOG" 2>&1
      WINEPATH="$(winepath -w "$C3X_STAGE/Conquests/C3X/tcc" 2>/dev/null || echo '')" \
        wine ./temp_c3x.exe >> "$LOG" 2>&1
      rm -f temp_c3x.exe
    ) || fail "C3X patching under Wine failed (see $LOG)"
    rm -f "$C3X_STAGE/Conquests/libtcc.dll"
    cp "$C3X_STAGE/Conquests/Civ3Conquests.exe" "$WORK_EXE"
    cp "$C3X_STAGE/Conquests/c3x_lift_meta.json" "$META_JSON"
  else
    say "  Already patched (skipping)."
  fi
else
  rm -f "$META_JSON"
  if [ ! -f "$WORK_EXE" ] || [ "$FORCE" -eq 1 ]; then
    cp "$GAME_DIR/Conquests/Civ3Conquests.exe" "$WORK_EXE"
    say "  Copied vanilla Civ3Conquests.exe -> work/Civ3Conquests.exe."
  else
    say "  Already copied (skipping)."
  fi
fi

# ---------------------------------------------------------------- 4. catalog & lift
step 4 "Cataloging and lifting Civ3Conquests.exe, jgl.dll, and sound.dll"

VTABLE_SEEDS="$WORK_DIR/vtable_seeds.json"
FUNCTIONS_JSON="$WORK_DIR/functions.json"
if [ ! -f "$VTABLE_SEEDS" ] || [ "$FORCE" -eq 1 ]; then
  run "Scanning vtables (Civ3Conquests.exe)" "$VENV_PY" "$TOOLS_DIR/cpp/vtable_scan.py" "$WORK_EXE" --seeds "$VTABLE_SEEDS"
fi
if [ ! -f "$FUNCTIONS_JSON" ] || [ "$FORCE" -eq 1 ]; then
  run "Disassembling Civ3Conquests.exe" "$VENV_PY" "$TOOLS_DIR/disasm/disasm32.py" "$WORK_EXE" -o "$FUNCTIONS_JSON" --seed-functions "$VTABLE_SEEDS"
fi

for m in jgl sound; do
  if [ ! -f "$WORK_DIR/$m.dll" ] || [ "$FORCE" -eq 1 ]; then
    run "Rebasing $m.dll for wasm32" "$VENV_PY" -c "import sys; sys.path.insert(0, '$ROOT'); import run_lift; run_lift.copy_dll('$m', game_dir=sys.argv[1], bases=run_lift.WASM_DLLS)" "$GAME_DIR"
  fi
  if [ ! -f "$WORK_DIR/${m}_vtable_seeds.json" ] || [ "$FORCE" -eq 1 ]; then
    run "Scanning vtables ($m.dll)" "$VENV_PY" "$TOOLS_DIR/cpp/vtable_scan.py" "$WORK_DIR/$m.dll" --seeds "$WORK_DIR/${m}_vtable_seeds.json"
  fi
  if [ ! -f "$WORK_DIR/${m}_functions.json" ] || [ "$FORCE" -eq 1 ]; then
    run "Disassembling $m.dll" "$VENV_PY" "$TOOLS_DIR/disasm/disasm32.py" "$WORK_DIR/$m.dll" -o "$WORK_DIR/${m}_functions.json" --seed-functions "$WORK_DIR/${m}_vtable_seeds.json"
  fi
done

if [ ! -f "$ROOT/src/recomp/gen/recomp_dispatch.c" ] || [ "$FORCE" -eq 1 ]; then
  if [ "$ENABLE_C3X" -eq 1 ]; then
    run "Lifting Civ3Conquests.exe (c3x)" "$VENV_PY" "$ROOT/run_lift.py" --all --drive32 --c3x "$META_JSON"
  else
    run "Lifting Civ3Conquests.exe (vanilla)" "$VENV_PY" "$ROOT/run_lift.py" --all --drive32
  fi
else
  say "  Exe lift already exists (skipping)."
fi
for m in jgl sound; do
  if [ ! -f "$ROOT/src/recomp/gen_$m/recomp_dispatch.inc" ] || [ "$FORCE" -eq 1 ]; then
    run "Lifting $m.dll" "$VENV_PY" "$ROOT/run_lift.py" --all --drive32 --wasm-bases --game-dir "$GAME_DIR" --module "$m"
  else
    say "  $m.dll lift already exists (skipping)."
  fi
done

# ---------------------------------------------------------------- 5. build wasm
step 5 "Compiling WebAssembly (build-wasm/, -O3 ThinLTO)"

BUILD_DIR="$ROOT/build-wasm"
C3X_FLAG="OFF"
[ "$ENABLE_C3X" -eq 1 ] && C3X_FLAG="ON"
CPUS="$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 4)"
[ "$CPUS" -gt 12 ] && CPUS=12
[ "$CPUS" -lt 2 ] && CPUS=2

if [ ! -f "$BUILD_DIR/build.ninja" ] || [ "$FORCE" -eq 1 ]; then
  run "Configuring CMake (Emscripten)" emcmake cmake -S "$ROOT" -B "$BUILD_DIR" -G Ninja \
    -DCMAKE_BUILD_TYPE=Release -DGEN_OPT=-O3 \
    -DPCRECOMP="$PCRECOMP_DIR" \
    -DCIV3_ENABLE_C3X="$C3X_FLAG" \
    -DC3X_DIR="$C3X_DIR"
fi
run "Building civ3_wasm and civ3_harness (-j $CPUS)" cmake --build "$BUILD_DIR" --target civ3_wasm civ3_harness -j "$CPUS"

# ---------------------------------------------------------------- 6. assets
step 6 "Transcoding videos and packing assets (web-assets/)"

ASSETS_DIR="$ROOT/web-assets"
mkdir -p "$ASSETS_DIR/video"
run "Transcoding .bik movies to WebM" "$VENV_PY" "$ROOT/tools/transcode_bik.py" --all --game-root "$GAME_DIR" --out-dir "$ASSETS_DIR/video"

if [ "$ENABLE_C3X" -eq 1 ]; then
  run "Generating C3X config schema JSON" "$VENV_PY" "$ROOT/tools/parse_c3x_config.py" --input "$C3X_DIR/default.c3x_config.ini" --output "$ASSETS_DIR/c3x_config_schema.json"
  run "Packing assets (c3x)" "$VENV_PY" "$ROOT/tools/pack_assets.py" --steam-root "$GAME_DIR" --work-root "$WORK_DIR" --out-root "$ASSETS_DIR" --c3x-root "$C3X_DIR"
  run "Verifying assets (c3x)" "$VENV_PY" "$ROOT/tools/pack_assets.py" --verify --steam-root "$GAME_DIR" --work-root "$WORK_DIR" --out-root "$ASSETS_DIR" --c3x-root "$C3X_DIR"
else
  run "Packing assets (vanilla)" "$VENV_PY" "$ROOT/tools/pack_assets.py" --steam-root "$GAME_DIR" --work-root "$WORK_DIR" --out-root "$ASSETS_DIR" --no-c3x
  run "Verifying assets (vanilla)" "$VENV_PY" "$ROOT/tools/pack_assets.py" --verify --steam-root "$GAME_DIR" --work-root "$WORK_DIR" --out-root "$ASSETS_DIR" --no-c3x
fi

# ---------------------------------------------------------------- 7. dist
step 7 "Assembling self-contained dist/ bundle"

DIST_DIR="$ROOT/dist"
mkdir -p "$DIST_DIR/web" "$DIST_DIR/build" "$DIST_DIR/assets"
cp "$ROOT/web/"* "$DIST_DIR/web/"
cp "$ROOT/web/serve.mjs" "$DIST_DIR/serve.mjs"
for bin in civ3_wasm.js civ3_wasm.wasm civ3_harness.js civ3_harness.wasm; do
  [ -f "$BUILD_DIR/$bin" ] && cp "$BUILD_DIR/$bin" "$DIST_DIR/build/$bin"
done
cp -r "$ASSETS_DIR/"* "$DIST_DIR/assets/"

cat > "$DIST_DIR/start.sh" <<EOF
#!/bin/sh
set -e
cd "\$(dirname "\$0")"
PORT="\${1:-$PORT}"
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 18+ not found on PATH." >&2
  exit 1
fi
echo "Starting Civilization III: Conquests (WebAssembly) server..."
echo "Open http://127.0.0.1:\$PORT in Chrome or Chromium 137+."
echo "Press Ctrl+C to stop the server."
echo
exec node ./serve.mjs --port "\$PORT"
EOF
chmod +x "$DIST_DIR/start.sh"

printf '@echo off\r\nsetlocal\r\ncd /d "%%~dp0"\r\nset "PORT=%%~1"\r\nif "%%PORT%%"=="" set "PORT=%s"\r\nwhere node >nul 2>nul\r\nif %%ERRORLEVEL%% NEQ 0 (\r\n  echo Error: Node.js 18+ not found on PATH.\r\n  pause\r\n  exit /b 1\r\n)\r\nnode "%%~dp0serve.mjs" --port %%PORT%%\r\n' "$PORT" > "$DIST_DIR/start.bat"

printf '%s\n' "$MODE" > "$MODE_FILE"

printf '\n\033[32mDone! (%s mode)\033[0m\n' "$MODE"
echo "Run:  ./dist/start.sh"
echo "Open: http://127.0.0.1:$PORT  (Chrome or Chromium 137+)"
