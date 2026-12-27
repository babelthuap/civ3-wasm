# One-command setup for Civilization III: Conquests (WebAssembly).
#
# Run from the repository root via Setup-Wasm.cmd (or powershell -File tools\setup_wasm.ps1):
#   .\Setup-Wasm.cmd                    # Full build with C3X R28 (default on Windows)
#   .\Setup-Wasm.cmd --no-c3x           # Vanilla Civ 3 Conquests (no C3X)
#   .\Setup-Wasm.cmd --game-dir "D:\SteamLibrary\...\Sid Meier's Civilization III Complete"
#   .\Setup-Wasm.cmd --force            # Rebuild every step from scratch
#   .\Setup-Wasm.cmd --yes              # Non-interactive (accept winget prompts automatically)
#
# Supports both --kebab-case and -PowerShellCase flags.
# Strictly read-only on your Steam install folder.

$ErrorActionPreference = 'Stop'

# ---- Parse arguments (accepts both --flag and -Flag styles) ----------------
$NoC3X = $false
$Force = $false
$Yes = $false
$GameArg = ''
$PcrecompArg = ''
$EmsdkArg = ''
$Port = 8083

$i = 0
while ($i -lt $args.Count) {
  $a = "$($args[$i])"
  $k = $a
  $v = $null
  if ($a -match '^(--?[^=]+)=(.*)$') {
    $k = $Matches[1]
    $v = $Matches[2]
  }
  switch ($k.ToLowerInvariant()) {
    '--no-c3x'   { $NoC3X = $true }
    '-noc3x'     { $NoC3X = $true }
    '--c3x'      { $NoC3X = $false }
    '-c3x'       { $NoC3X = $false }
    '--force'    { $Force = $true }
    '-force'     { $Force = $true }
    '--yes'      { $Yes = $true }
    '-yes'       { $Yes = $true }
    '-y'         { $Yes = $true }
    '--game-dir' { if ($null -eq $v) { $i++; $v = "$($args[$i])" }; $GameArg = $v }
    '-gamedir'   { if ($null -eq $v) { $i++; $v = "$($args[$i])" }; $GameArg = $v }
    '-game'      { if ($null -eq $v) { $i++; $v = "$($args[$i])" }; $GameArg = $v }
    '--pcrecomp' { if ($null -eq $v) { $i++; $v = "$($args[$i])" }; $PcrecompArg = $v }
    '-pcrecomp'  { if ($null -eq $v) { $i++; $v = "$($args[$i])" }; $PcrecompArg = $v }
    '--emsdk'    { if ($null -eq $v) { $i++; $v = "$($args[$i])" }; $EmsdkArg = $v }
    '-emsdk'     { if ($null -eq $v) { $i++; $v = "$($args[$i])" }; $EmsdkArg = $v }
    '--port'     { if ($null -eq $v) { $i++; $v = "$($args[$i])" }; $Port = [int]$v }
    '-port'      { if ($null -eq $v) { $i++; $v = "$($args[$i])" }; $Port = [int]$v }
    '--help'     {
      Write-Host "Usage: .\Setup-Wasm.cmd [--no-c3x] [--game-dir DIR] [--pcrecomp DIR] [--emsdk DIR] [--port N] [--force] [--yes]"
      exit 0
    }
    '-h'         {
      Write-Host "Usage: .\Setup-Wasm.cmd [--no-c3x] [--game-dir DIR] [--pcrecomp DIR] [--emsdk DIR] [--port N] [--force] [--yes]"
      exit 0
    }
    default      { throw "Unknown argument: $a (run with --help for usage)" }
  }
  $i++
}

$EnableC3X = -not $NoC3X
$Mode = if ($EnableC3X) { 'c3x' } else { 'vanilla' }
$C3X_COMMIT = '52aaac6da2129793cee2959cb187e8a8b326f0c4'
$EMSDK_VER = '4.0.6'
$PCRECOMP_URL = 'https://github.com/babelthuap/pcrecomp-wasm.git'
$C3X_URL = 'https://github.com/maxpetul/C3X.git'

$Root = Split-Path -Parent $PSScriptRoot
$Parent = Split-Path -Parent $Root
$WorkDir = Join-Path $Root 'work'
$Log = Join-Path $Root 'setup-wasm.log'
Set-Location $Root
New-Item -ItemType Directory -Force $WorkDir | Out-Null

function Log($t) { Add-Content -Path $Log -Value $t -Encoding UTF8 }
function Say($t, $c = 'Gray') { Write-Host $t -ForegroundColor $c; Log $t }
function Step($n, $t) { Write-Host ""; Say "[$n/7] $t" 'Cyan' }
function Fail($t) {
  Say ""
  Say "Setup stopped: $t" 'Red'
  Say "Details are in $Log. Fix the issue and re-run .\Setup-Wasm.cmd; finished steps are skipped." 'Yellow'
  exit 1
}
function Ask($q) {
  if ($Yes) { Say "$q yes"; return $true }
  $a = Read-Host "$q (y/n)"
  return -not ($a -match '^[nN]')
}
function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function Exec([string[]]$cmd) {
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $rest = @($cmd | Select-Object -Skip 1)
  Log ("> " + ($cmd -join ' '))
  & $cmd[0] @rest 2>&1 | ForEach-Object { Log "$_" }
  $code = $LASTEXITCODE
  $ErrorActionPreference = $old
  return $code
}
function Run($what, [string[]]$cmd) {
  Say "  $what..."
  $code = Exec $cmd
  if ($code -ne 0) { Fail "$what failed (exit code $code)." }
}
function Run-CmdLine($what, [string]$cmdLine) {
  Say "  $what..."
  $old = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  Log ("> cmd /c " + $cmdLine)
  cmd /c $cmdLine 2>&1 | ForEach-Object { Log "$_" }
  $code = $LASTEXITCODE
  $ErrorActionPreference = $old
  if ($code -ne 0) { Fail "$what failed (exit code $code)." }
}
function Write-Utf8NoBom([string]$path, [string]$content) {
  $enc = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($path, $content, $enc)
}
function To-Fwd([string]$p) { return ($p -replace '\\', '/') }

Log "==== setup-wasm $(Get-Date -Format s) mode=$Mode"
Say "Civilization III: Conquests - WebAssembly Setup ($Mode mode)" 'White'
Say "Requires your Steam copy of Civilization III Complete and ~6 GB free disk space."
Say "Your Steam folder is strictly read-only and never modified."

# ---------------------------------------------------------------- 1. tools
Step 1 "Checking tools, Emscripten $EMSDK_VER, and pcrecomp-wasm"

function Find-Python {
  foreach ($c in @(@('py', '-3'), @('python'), @('python3'))) {
    if (-not (Get-Command $c[0] -ErrorAction SilentlyContinue)) { continue }
    $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    $rest = @($c | Select-Object -Skip 1)
    $v = (& $c[0] @rest --version 2>&1 | Out-String).Trim()
    $ErrorActionPreference = $old
    if ($v -match '^Python 3\.(\d+)' -and [int]$Matches[1] -ge 10) { return ,$c }
  }
  return $null
}

$missingNames = New-Object System.Collections.Generic.List[string]
$missingPkgs = New-Object System.Collections.Generic.List[object]
$seenIds = @{}
function Add-Missing([string]$name, [string]$wingetId, [string]$label) {
  if (-not ($missingNames -contains $name)) { $missingNames.Add($name) }
  if (-not $seenIds.ContainsKey($wingetId)) {
    $seenIds[$wingetId] = $true
    $missingPkgs.Add(@{ id = $wingetId; label = $label })
  }
}

$pyBase = Find-Python
if (-not $pyBase) {
  Add-Missing 'python' 'Python.Python.3.12' 'Python 3.12'
}

$toolChecks = @(
  @{ cmd = 'git';     name = 'git';    id = 'Git.Git';           label = 'Git for Windows' },
  @{ cmd = 'cmake';   name = 'cmake';  id = 'Kitware.CMake';     label = 'CMake 3.20+' },
  @{ cmd = 'ninja';   name = 'ninja';  id = 'Ninja-build.Ninja'; label = 'Ninja' },
  @{ cmd = 'node';    name = 'node';   id = 'OpenJS.NodeJS.LTS'; label = 'Node.js LTS' },
  @{ cmd = 'ffmpeg';  name = 'ffmpeg'; id = 'Gyan.FFmpeg';       label = 'FFmpeg' },
  @{ cmd = 'ffprobe'; name = 'ffmpeg'; id = 'Gyan.FFmpeg';       label = 'FFmpeg' }
)
foreach ($t in $toolChecks) {
  $found = Get-Command $t.cmd -ErrorAction SilentlyContinue
  if (-not $found) {
    Add-Missing $t.name $t.id $t.label
    continue
  }
  if ($t.cmd -eq 'node') {
    $nodeCheck = (& node -v).Trim()
    if ($nodeCheck -match '^v(\d+)' -and [int]$Matches[1] -lt 18) {
      Say "  Found Node.js $nodeCheck (18+ required)." 'Yellow'
      Add-Missing 'node' 'OpenJS.NodeJS.LTS' 'Node.js LTS'
    }
  }
}

if ($missingNames.Count -gt 0) {
  $nameList = $missingNames -join ', '
  Say "  Missing required tools: $nameList" 'Yellow'
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
    Fail "Missing required tools: $nameList. Install them manually (winget is not available) and re-run .\Setup-Wasm.cmd."
  }
  if (-not (Ask "  Install required tools $nameList via winget?")) {
    Fail "Missing required tools: $nameList. Install them and re-run .\Setup-Wasm.cmd."
  }
  foreach ($pkg in $missingPkgs) {
    Run "Installing $($pkg.label)" @('winget', 'install', '-e', '--id', $pkg.id, '--accept-package-agreements', '--accept-source-agreements')
  }
  Refresh-Path

  $stillMissing = New-Object System.Collections.Generic.List[string]
  $pyBase = Find-Python
  if (-not $pyBase) { $stillMissing.Add('python') }
  foreach ($c in @('git', 'cmake', 'ninja', 'node', 'ffmpeg', 'ffprobe')) {
    if (-not (Get-Command $c -ErrorAction SilentlyContinue)) {
      $stillMissing.Add($c)
    }
  }
  if ($stillMissing.Count -gt 0) {
    Fail "Installed tools are not all on PATH yet ($($stillMissing -join ', ')). Open a new terminal and re-run .\Setup-Wasm.cmd."
  }
}

Say "  System Python: $($pyBase -join ' ')"

# Repo-local venv for pefile & capstone
$VenvDir = Join-Path $Root '.venv'
$VenvPy = Join-Path $VenvDir 'Scripts\python.exe'
if (-not (Test-Path $VenvPy)) {
  Run "Creating Python venv (.venv)" ($pyBase + @('-m', 'venv', $VenvDir))
}
if ((Exec @($VenvPy, '-c', 'import pefile, capstone')) -ne 0) {
  Run "Installing pefile and capstone in .venv" @($VenvPy, '-m', 'pip', 'install', '--upgrade', 'pefile', 'capstone')
}
Say "  Venv Python: $VenvPy"

$nodeVerRaw = (& node -v).Trim()
if ($nodeVerRaw -match '^v(\d+)' -and [int]$Matches[1] -lt 18) {
  Fail "Node.js 18+ required (found $nodeVerRaw)."
}
Say "  Node.js: $nodeVerRaw"
$FfmpegExe = (Get-Command ffmpeg).Source
$FfprobeExe = (Get-Command ffprobe).Source

# Emscripten SDK
$EmsdkDir = ''
foreach ($cand in @($EmsdkArg, $env:EMSDK, (Join-Path $Root 'emsdk'), (Join-Path $Parent 'emsdk'))) {
  if ($cand -and (Test-Path (Join-Path $cand 'upstream\emscripten\emcc.bat'))) {
    $EmsdkDir = (Resolve-Path $cand).Path
    break
  }
}
if (-not $EmsdkDir) {
  $EmsdkDir = Join-Path $Root 'emsdk'
  if (-not (Test-Path (Join-Path $EmsdkDir 'emsdk.bat'))) {
    Run "Cloning emsdk" @('git', 'clone', '--depth', '1', 'https://github.com/emscripten-core/emsdk.git', $EmsdkDir)
  }
  Run "Installing Emscripten $EMSDK_VER" @((Join-Path $EmsdkDir 'emsdk.bat'), 'install', $EMSDK_VER)
  Run "Activating Emscripten $EMSDK_VER" @((Join-Path $EmsdkDir 'emsdk.bat'), 'activate', $EMSDK_VER)
}
# Export Emscripten env vars into current PowerShell session
$env:EMSDK = $EmsdkDir
$env:EM_CONFIG = Join-Path $EmsdkDir '.emscripten'
$emPaths = @(
  $EmsdkDir,
  (Join-Path $EmsdkDir 'upstream\emscripten'),
  (Join-Path $EmsdkDir 'upstream\bin')
)
$emNodeDirs = Get-ChildItem (Join-Path $EmsdkDir 'node') -Directory -ErrorAction SilentlyContinue
if ($emNodeDirs) { $emPaths += (Join-Path $emNodeDirs[0].FullName 'bin') }
$emPyDirs = Get-ChildItem (Join-Path $EmsdkDir 'python') -Directory -ErrorAction SilentlyContinue
if ($emPyDirs) {
  $emPy = Join-Path $emPyDirs[0].FullName 'python.exe'
  if (Test-Path $emPy) { $env:EMSDK_PYTHON = $emPy }
}
$env:Path = ($emPaths -join ';') + ';' + $env:Path
$EmcmakeBat = Join-Path $EmsdkDir 'upstream\emscripten\emcmake.bat'
$EmbuilderBat = Join-Path $EmsdkDir 'upstream\emscripten\embuilder.bat'
if (-not (Test-Path $EmcmakeBat)) { Fail "emcmake.bat not found under $EmsdkDir." }
Say "  Emscripten: $EmsdkDir"

# Pre-warm ThinLTO ports to avoid Emscripten 4.0.6 nested cache-lock assertion
Run "Pre-warming ThinLTO ports (freetype, sdl2_ttf-mt)" @($EmbuilderBat, 'build', 'freetype', 'sdl2_ttf-mt', '--lto=thin')

# pcrecomp-wasm toolkit
$PcrecompDir = ''
function Test-PcrecompHooks([string]$dir) {
  $hdr = Join-Path $dir 'runtime\win32hle\win32hle.h'
  return (Test-Path $hdr) -and ((Get-Content $hdr -Raw) -match 'hle_dsound_ext_ctl')
}
foreach ($cand in @($PcrecompArg, $env:PCRECOMP, (Join-Path $Parent 'pcrecomp-wasm'), (Join-Path $WorkDir 'pcrecomp-wasm'), (Join-Path $Parent 'pcrecomp'))) {
  if ($cand -and (Test-PcrecompHooks $cand)) {
    $PcrecompDir = (Resolve-Path $cand).Path
    break
  }
}
if (-not $PcrecompDir) {
  $PcrecompDir = Join-Path $WorkDir 'pcrecomp-wasm'
  Run "Cloning pcrecomp-wasm" @('git', 'clone', '--depth', '1', '--branch', 'main', $PCRECOMP_URL, $PcrecompDir)
}
if (-not (Test-PcrecompHooks $PcrecompDir)) {
  Fail "pcrecomp at $PcrecompDir is missing the generic Emscripten/host hooks (hle_dsound_ext_ctl in runtime\win32hle\win32hle.h)."
}
$env:PCRECOMP = $PcrecompDir
$ToolsDir = Join-Path $PcrecompDir 'tools'
Say "  pcrecomp-wasm: $PcrecompDir"

# ---------------------------------------------------------------- 2. find game
Step 2 "Locating Civilization III Complete (read-only)"

function Is-Install([string]$d) {
  return ($d -and
    (Test-Path (Join-Path $d 'Conquests\Civ3Conquests.exe')) -and
    (Test-Path (Join-Path $d 'Conquests\jgl.dll')) -and
    (Test-Path (Join-Path $d 'Conquests\sound.dll')) -and
    (Test-Path (Join-Path $d 'Conquests\LSANS.TTF')))
}
function Find-Steam {
  $roots = @()
  foreach ($k in 'HKCU:\Software\Valve\Steam', 'HKLM:\SOFTWARE\WOW6432Node\Valve\Steam') {
    try { $roots += (Get-ItemProperty $k -ErrorAction Stop).SteamPath } catch {}
    try { $roots += (Get-ItemProperty $k -ErrorAction Stop).InstallPath } catch {}
  }
  foreach ($r in ($roots | Where-Object { $_ } | Select-Object -Unique)) {
    $libs = @($r)
    $vdf = Join-Path $r 'steamapps\libraryfolders.vdf'
    if (Test-Path $vdf) {
      $libs += (Select-String -Path $vdf -Pattern '"path"\s+"([^"]+)"' | ForEach-Object { $_.Matches[0].Groups[1].Value -replace '\\\\', '\' })
    }
    foreach ($l in $libs) {
      $d = Join-Path $l "steamapps\common\Sid Meier's Civilization III Complete"
      if (Is-Install $d) { return $d }
    }
  }
  return ''
}

$GameDir = $GameArg.Trim('"', ' ')
if (-not (Is-Install $GameDir)) {
  if ($GameDir) { Fail "Not a valid Civ 3 Complete install: $GameDir (expected Conquests\Civ3Conquests.exe, jgl.dll, sound.dll, LSANS.TTF)." }
  $GameDir = Find-Steam
  if ($GameDir) { Say "  Found Steam install: $GameDir" }
}
if (-not (Is-Install $GameDir) -and $Yes) {
  Fail "Civilization III Complete not found automatically. Pass --game-dir `"PATH`"."
}
while (-not (Is-Install $GameDir)) {
  $GameDir = (Read-Host "  Enter your Civilization III Complete folder (contains Conquests\)").Trim('"', ' ')
  if (-not (Is-Install $GameDir)) { Say "  Missing required Conquests files in that folder." 'Yellow' }
}
$GameDir = (Resolve-Path $GameDir).Path
Say "  Game dir: $GameDir"

# Detect build-mode change (c3x <-> vanilla) and clear mode-specific artifacts
$ModeFile = Join-Path $WorkDir '.wasm_mode'
$PrevMode = if (Test-Path $ModeFile) { (Get-Content $ModeFile -Raw).Trim() } else { '' }
if ($PrevMode -and $PrevMode -ne $Mode) {
  Say "  Build mode changed ($PrevMode -> $Mode); clearing mode-specific build outputs..." 'Yellow'
  foreach ($rel in @(
    'work\Civ3Conquests.exe', 'work\c3x_lift_meta.json',
    'work\functions.json', 'work\vtable_seeds.json',
    'src\recomp\gen', 'build-wasm',
    'web-assets\manifest.json', 'web-assets\c3x_config_schema.json',
    'dist\build', 'dist\assets\manifest.json', 'dist\assets\c3x_config_schema.json'
  )) {
    $tp = Join-Path $Root $rel
    if (Test-Path $tp) { Remove-Item -Recurse -Force $tp }
  }
}

# ---------------------------------------------------------------- 3. prepare exe
Step 3 "Preparing work\Civ3Conquests.exe ($Mode mode)"

$WorkExe = Join-Path $WorkDir 'Civ3Conquests.exe'
$MetaJson = Join-Path $WorkDir 'c3x_lift_meta.json'
$C3xDir = Join-Path $WorkDir 'c3x'
$C3xStage = Join-Path $WorkDir 'c3x-stage'
$PatchFile = Join-Path $Root 'patches\c3x-r28-wasm.patch'

if ($EnableC3X) {
  if (-not (Test-Path $PatchFile)) { Fail "Missing C3X patch file: $PatchFile" }

  # Fetch & patch maxpetul/C3X at pinned commit (sparse checkout, no C3X redistributed in this repo)
  if (-not (Test-Path (Join-Path $C3xDir '.git'))) {
    if (Test-Path $C3xDir) { Remove-Item -Recurse -Force $C3xDir }
    Run "Cloning maxpetul/C3X (sparse)" @('git', 'clone', '-c', 'core.autocrlf=false', '--filter=blob:none', '--no-checkout', $C3X_URL, $C3xDir)
    Run "Configuring C3X sparse checkout" @(
      'git', '-C', $C3xDir, 'sparse-checkout', 'set', '--no-cone',
      '/source/', '/tcc/', '/lend/', '/Trade Net X/', '/Art/', '/Text/',
      '/default.c3x_config.ini', '/default.districts_config.txt',
      '/default.districts_natural_wonders_config.txt',
      '/default.districts_wonders_config.txt', '/default.tile_animations.txt'
    )
    $rcFetch = Exec @('git', '-C', $C3xDir, 'cat-file', '-e', "$C3X_COMMIT^{commit}")
    if ($rcFetch -ne 0) {
      Run "Fetching pinned C3X commit" @('git', '-C', $C3xDir, 'fetch', '--depth', '1', 'origin', $C3X_COMMIT)
    }
    Run "Checking out pinned C3X commit" @('git', '-C', $C3xDir, 'checkout', '--detach', $C3X_COMMIT)
  }

  # Apply patch idempotently
  $alreadyApplied = (Exec @('git', '-C', $C3xDir, 'apply', '--reverse', '--check', '--whitespace=nowarn', $PatchFile)) -eq 0
  if (-not $alreadyApplied) {
    Run "Applying patches\c3x-r28-wasm.patch" @('git', '-C', $C3xDir, 'apply', '--whitespace=nowarn', $PatchFile)
  } else {
    Say "  C3X patch already applied."
  }

  if (-not (Test-Path $WorkExe) -or -not (Test-Path $MetaJson) -or $Force) {
    if (Test-Path $C3xStage) { Remove-Item -Recurse -Force $C3xStage }
    $StageConq = Join-Path $C3xStage 'Conquests'
    $StageC3x = Join-Path $StageConq 'C3X'
    New-Item -ItemType Directory -Force $StageC3x | Out-Null
    Copy-Item (Join-Path $GameDir 'Conquests\Civ3Conquests.exe') (Join-Path $StageConq 'Civ3Conquests.exe') -Force
    foreach ($item in Get-ChildItem $C3xDir -Force | Where-Object { $_.Name -ne '.git' }) {
      Copy-Item $item.FullName (Join-Path $StageC3x $item.Name) -Recurse -Force
    }
    # Copy libtcc.dll alongside Conquests\ transiently in case ep.c looks in cwd after chdir
    $libtccSrc = Join-Path $StageC3x 'tcc\libtcc.dll'
    $libtccTmp = Join-Path $StageConq 'libtcc.dll'
    if (Test-Path $libtccSrc) { Copy-Item $libtccSrc $libtccTmp -Force }

    Say "  Running headless C3X static patcher (ep.c)..."
    $oldPath = $env:Path
    $oldCwd = (Get-Location).Path
    try {
      $env:Path = (Join-Path $StageC3x 'tcc') + ';' + $env:Path
      Set-Location $StageC3x
      $rc1 = Exec @('tcc\tcc.exe', '-m32', '-Wl,-nostdlib', '-g', '-lmsvcrt', '-luser32', '-lkernel32', '-DC3X_INSTALL', '-DC3X_HEADLESS_INSTALL', 'source\ep.c', '-o', 'temp_c3x.exe')
      if ($rc1 -ne 0) { Fail "Compiling C3X ep.c failed (exit code $rc1)." }
      $rc2 = Exec @('.\temp_c3x.exe')
      if ($rc2 -ne 0) { Fail "Running C3X static patcher failed (exit code $rc2)." }
      if (Test-Path 'temp_c3x.exe') { Remove-Item -Force 'temp_c3x.exe' }
    } finally {
      Set-Location $oldCwd
      $env:Path = $oldPath
      if (Test-Path $libtccTmp) { Remove-Item -Force $libtccTmp }
    }

    Copy-Item (Join-Path $StageConq 'Civ3Conquests.exe') $WorkExe -Force
    Copy-Item (Join-Path $StageConq 'c3x_lift_meta.json') $MetaJson -Force
    Say "  Patched work\Civ3Conquests.exe and generated work\c3x_lift_meta.json."
  } else {
    Say "  Already patched (skipping)."
  }
} else {
  if (Test-Path $MetaJson) { Remove-Item -Force $MetaJson }
  if (-not (Test-Path $WorkExe) -or $Force) {
    Copy-Item (Join-Path $GameDir 'Conquests\Civ3Conquests.exe') $WorkExe -Force
    Say "  Copied vanilla Civ3Conquests.exe -> work\Civ3Conquests.exe."
  } else {
    Say "  Already copied (skipping)."
  }
}

# ---------------------------------------------------------------- 4. catalog & lift
Step 4 "Cataloging and lifting Civ3Conquests.exe, jgl.dll, and sound.dll"

$VtableSeeds = Join-Path $WorkDir 'vtable_seeds.json'
$FunctionsJson = Join-Path $WorkDir 'functions.json'
if (-not (Test-Path $VtableSeeds) -or $Force) {
  Run "Scanning vtables (Civ3Conquests.exe)" @($VenvPy, "$ToolsDir\cpp\vtable_scan.py", $WorkExe, '--seeds', $VtableSeeds)
}
if (-not (Test-Path $FunctionsJson) -or $Force) {
  Run "Disassembling Civ3Conquests.exe (may take several minutes)" @($VenvPy, "$ToolsDir\disasm\disasm32.py", $WorkExe, '-o', $FunctionsJson, '--seed-functions', $VtableSeeds)
}

foreach ($m in @('jgl', 'sound')) {
  $mDll = Join-Path $WorkDir "$m.dll"
  $mSeeds = Join-Path $WorkDir "${m}_vtable_seeds.json"
  $mFuncs = Join-Path $WorkDir "${m}_functions.json"
  if (-not (Test-Path $mDll) -or $Force) {
    $gdEsc = $GameDir -replace "'", "\'"
    Run "Rebasing $m.dll for wasm32" @($VenvPy, '-c', "import sys; sys.path.insert(0, r'$Root'); import run_lift; run_lift.copy_dll('$m', game_dir=r'$gdEsc', bases=run_lift.WASM_DLLS)")
  }
  if (-not (Test-Path $mSeeds) -or $Force) {
    Run "Scanning vtables ($m.dll)" @($VenvPy, "$ToolsDir\cpp\vtable_scan.py", $mDll, '--seeds', $mSeeds)
  }
  if (-not (Test-Path $mFuncs) -or $Force) {
    Run "Disassembling $m.dll" @($VenvPy, "$ToolsDir\disasm\disasm32.py", $mDll, '-o', $mFuncs, '--seed-functions', $mSeeds)
  }
}

$GenExeDispatch = Join-Path $Root 'src\recomp\gen\recomp_dispatch.c'
if (-not (Test-Path $GenExeDispatch) -or $Force) {
  $liftArgs = @($VenvPy, 'run_lift.py', '--all', '--drive32')
  if ($EnableC3X) { $liftArgs += @('--c3x', $MetaJson) }
  Run "Lifting Civ3Conquests.exe ($Mode)" $liftArgs
} else {
  Say "  Exe lift already exists (skipping)."
}
foreach ($m in @('jgl', 'sound')) {
  $mInc = Join-Path $Root "src\recomp\gen_$m\recomp_dispatch.inc"
  if (-not (Test-Path $mInc) -or $Force) {
    Run "Lifting $m.dll" @($VenvPy, 'run_lift.py', '--all', '--drive32', '--wasm-bases', '--game-dir', $GameDir, '--module', $m)
  } else {
    Say "  $m.dll lift already exists (skipping)."
  }
}

# ---------------------------------------------------------------- 5. build wasm
Step 5 "Compiling WebAssembly (build-wasm\, -O3 ThinLTO)"

$BuildDir = Join-Path $Root 'build-wasm'
$WasmOut = Join-Path $BuildDir 'civ3_wasm.wasm'
$C3xFlag = if ($EnableC3X) { 'ON' } else { 'OFF' }
$jobs = [Math]::Min([Environment]::ProcessorCount, 12)
if ($jobs -lt 2) { $jobs = 2 }

if (-not (Test-Path (Join-Path $BuildDir 'build.ninja')) -or $Force) {
  Run "Configuring CMake (Emscripten)" @(
    $EmcmakeBat, 'cmake',
    '-S', (To-Fwd $Root),
    '-B', (To-Fwd $BuildDir),
    '-G', 'Ninja',
    '-DCMAKE_BUILD_TYPE=Release',
    '-DGEN_OPT=-O3',
    "-DPCRECOMP=$(To-Fwd $PcrecompDir)",
    "-DCIV3_ENABLE_C3X=$C3xFlag",
    "-DC3X_DIR=$(To-Fwd $C3xDir)"
  )
}
Run "Building civ3_wasm and civ3_harness (-j $jobs)" @('cmake', '--build', $BuildDir, '--target', 'civ3_wasm', 'civ3_harness', '-j', "$jobs")
if (-not (Test-Path $WasmOut)) { Fail "Build succeeded but $WasmOut is missing." }

# ---------------------------------------------------------------- 6. assets
Step 6 "Transcoding videos and packing assets (web-assets\)"

$AssetsDir = Join-Path $Root 'web-assets'
New-Item -ItemType Directory -Force (Join-Path $AssetsDir 'video') | Out-Null
Run "Transcoding .bik movies to WebM" @($VenvPy, 'tools\transcode_bik.py', '--all', '--game-root', $GameDir, '--out-dir', (Join-Path $AssetsDir 'video'), '--ffmpeg', $FfmpegExe, '--ffprobe', $FfprobeExe)

if ($EnableC3X) {
  Run "Generating C3X config schema JSON" @($VenvPy, 'tools\parse_c3x_config.py', '--input', (Join-Path $C3xDir 'default.c3x_config.ini'), '--output', (Join-Path $AssetsDir 'c3x_config_schema.json'))
}

$packArgs = @($VenvPy, 'tools\pack_assets.py', '--steam-root', $GameDir, '--work-root', $WorkDir, '--out-root', $AssetsDir, '--ffprobe', $FfprobeExe)
if ($EnableC3X) { $packArgs += @('--c3x-root', $C3xDir) } else { $packArgs += '--no-c3x' }
Run "Packing core.pack, scenarios.pack, music, and manifest.json" $packArgs

$verifyArgs = @($VenvPy, 'tools\pack_assets.py', '--verify', '--steam-root', $GameDir, '--work-root', $WorkDir, '--out-root', $AssetsDir, '--ffprobe', $FfprobeExe)
if ($EnableC3X) { $verifyArgs += @('--c3x-root', $C3xDir) } else { $verifyArgs += '--no-c3x' }
Run "Verifying packed assets" $verifyArgs

# ---------------------------------------------------------------- 7. dist
Step 7 "Assembling self-contained dist\ bundle"

$DistDir = Join-Path $Root 'dist'
New-Item -ItemType Directory -Force (Join-Path $DistDir 'web'), (Join-Path $DistDir 'build'), (Join-Path $DistDir 'assets') | Out-Null

Copy-Item (Join-Path $Root 'web\*') (Join-Path $DistDir 'web\') -Force
Copy-Item (Join-Path $Root 'web\serve.mjs') (Join-Path $DistDir 'serve.mjs') -Force
foreach ($bin in @('civ3_wasm.js', 'civ3_wasm.wasm', 'civ3_harness.js', 'civ3_harness.wasm')) {
  $srcBin = Join-Path $BuildDir $bin
  if (Test-Path $srcBin) { Copy-Item $srcBin (Join-Path $DistDir "build\$bin") -Force }
}
Copy-Item (Join-Path $AssetsDir '*') (Join-Path $DistDir 'assets\') -Recurse -Force

$startBat = @"
@echo off
setlocal
cd /d "%~dp0"
set "PORT=%~1"
if "%PORT%"=="" set "PORT=$Port"
where node >nul 2>nul
if %ERRORLEVEL% NEQ 0 (
  echo Error: Node.js 18+ not found on PATH.
  pause
  exit /b 1
)
echo Starting Civilization III: Conquests (WebAssembly) server...
echo Open http://127.0.0.1:%PORT% in Chrome or Chromium 137+.
echo Press Ctrl+C to stop the server.
echo.
node "%~dp0serve.mjs" --port %PORT%
"@ -replace "`r?`n", "`r`n"
[System.IO.File]::WriteAllText((Join-Path $DistDir 'start.bat'), $startBat, [System.Text.Encoding]::ASCII)

$startSh = @"
#!/bin/sh
set -e
cd "`$(dirname "`$0")"
PORT="`${1:-$Port}"
if ! command -v node >/dev/null 2>&1; then
  echo "Error: Node.js 18+ not found on PATH." >&2
  exit 1
fi
echo "Starting Civilization III: Conquests (WebAssembly) server..."
echo "Open http://127.0.0.1:`$PORT in Chrome or Chromium 137+."
echo "Press Ctrl+C to stop the server."
echo
exec node ./serve.mjs --port "`$PORT"
"@ -replace "`r?`n", "`n"
Write-Utf8NoBom (Join-Path $DistDir 'start.sh') $startSh

Write-Utf8NoBom $ModeFile "$Mode`n"

Write-Host ""
Say "Done! ($Mode mode)" 'Green'
Say "Run:  .\dist\start.bat" 'White'
Say "Open: http://127.0.0.1:$Port  (Chrome or Chromium 137+)" 'White'
