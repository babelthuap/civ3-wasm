/*
 * app.js - Main shell controller for Civilization III: Conquests (WebAssembly).
 *
 * Responsibilities:
 *   - Single-tab OPFS lock via navigator.locks (+ OPFS_LOCK_ERROR handling)
 *   - Start gate ("Click to Play" + ?autostart=1) with AudioContext/media unlock
 *   - Fetches /assets/manifest.json and initializes /io_worker.js
 *   - Creates WebGL renderer (renderer_webgl.js) and wires Module.* hooks:
 *       hlePresent, hleMenu, hlePopupMenu, civ3AttachVfsRpc, Civ3Media
 *   - Loads /build/civ3_harness.js (?harness=1) or /build/civ3_wasm.js
 *   - Calls _civ3_init_vfs() on runtime init and _civ3_notify_save_change() on imports/deletes
 *   - Input protection (preserves F1-F11, Space, Tab, Backspace, Arrows, Alt; leaves F12 & Ctrl+Shift+I alone)
 *   - Saves drawer (LIST/EXPORT/IMPORT/DELETE) & Diagnostics drawer (live metrics + last 100 log lines)
 */

import { createWebGLRenderer, SCALING_MODES } from './renderer_webgl.js';
import { initC3XConfigUI } from './c3x_config_ui.js';

const params = new URLSearchParams(window.location.search);
const USE_HARNESS = params.get('harness') === '1';
const AUTOSTART = params.get('autostart') === '1';

const LOCK_NAME = 'civ3-recomp-opfs-lock';
const MAX_LOG_LINES = 100;

// DOM elements
const els = {
  toolbar: document.getElementById('toolbar'),
  statusDot: document.getElementById('status-dot'),
  statusText: document.getElementById('status-text'),
  scaleSelect: document.getElementById('scale-select'),
  btnMute: document.getElementById('btn-mute'),
  btnFullscreen: document.getElementById('btn-fullscreen'),
  btnSaves: document.getElementById('btn-saves'),
  btnDiag: document.getElementById('btn-diag'),
  gameStage: document.getElementById('game-stage'),
  sdlCanvas: document.getElementById('canvas'),
  glCanvas: document.getElementById('gl-canvas'),
  videoOverlay: document.getElementById('video-overlay'),
  startGate: document.getElementById('start-gate'),
  resSelect: document.getElementById('res-select'),
  chkSkipIntro: document.getElementById('chk-skip-intro'),
  btnC3xConfig: document.getElementById('btn-c3x-config'),
  c3xBadge: document.getElementById('c3x-badge'),
  c3xRow: document.getElementById('gate-c3x-row'),
  btnPlay: document.getElementById('btn-play'),
  gateProgress: document.getElementById('gate-progress'),
  chkSecure: document.getElementById('chk-secure'),
  chkIsolated: document.getElementById('chk-isolated'),
  lockBanner: document.getElementById('lock-banner'),
  lockMessage: document.getElementById('lock-message'),
  savesDrawer: document.getElementById('saves-drawer'),
  btnSavesClose: document.getElementById('btn-saves-close'),
  btnSaveRefresh: document.getElementById('btn-save-refresh'),
  btnSaveImport: document.getElementById('btn-save-import'),
  saveFileInput: document.getElementById('save-file-input'),
  savesList: document.getElementById('saves-list'),
  diagDrawer: document.getElementById('diag-drawer'),
  btnDiagClose: document.getElementById('btn-diag-close'),
  btnLogClear: document.getElementById('btn-log-clear'),
  diagLog: document.getElementById('diag-log'),
  dSecure: document.getElementById('d-secure'),
  dIsolated: document.getElementById('d-isolated'),
  dWasmMem: document.getElementById('d-wasm-mem'),
  dJsHeap: document.getElementById('d-js-heap'),
  dCache: document.getElementById('d-cache'),
  dCoreBytes: document.getElementById('d-core-bytes'),
  dScenBytes: document.getElementById('d-scen-bytes'),
  dWebgl: document.getElementById('d-webgl'),
  dRes: document.getElementById('d-res'),
  dMusic: document.getElementById('d-music'),
  popupBackdrop: document.getElementById('popup-menu-backdrop'),
};

// Runtime state
let ioWorker = null;
let emModule = null;
let gameStarted = false;
let runtimeReady = false;
let muted = false;
let lockBlocked = false;
let lastWorkerStats = null;
let audioCtx = null;
let diagTimer = 0;
let lastMousePos = { x: 240, y: 180 };

const logLines = [];
const utf8Enc = new TextEncoder();
const pendingWorkerReqs = new Map();
let nextReqId = 1;

// Initialize environment checks immediately
function updateEnvChecks() {
  const sec = !!window.isSecureContext;
  const iso = !!window.crossOriginIsolated;
  els.chkSecure.textContent = sec ? 'OK' : 'NO';
  els.chkSecure.className = sec ? 'chk-ok' : 'chk-err';
  els.chkIsolated.textContent = iso ? 'OK' : 'NO';
  els.chkIsolated.className = iso ? 'chk-ok' : 'chk-err';
  els.dSecure.textContent = String(sec);
  els.dIsolated.textContent = String(iso);
}

function setStatus(text, state = '') {
  els.statusText.textContent = text;
  els.statusDot.className = 'tb-dot' + (state ? ' ' + state : '');
}

function setProgress(text) {
  els.gateProgress.textContent = text;
}

function appendLog(text, isErr = false) {
  const str = String(text ?? '');
  const split = str.split('\n');
  for (const line of split) {
    if (line.length === 0 && split.length > 1) continue;
    logLines.push({ text: line, isErr });
  }
  while (logLines.length > MAX_LOG_LINES) logLines.shift();

  if (els.diagDrawer.classList.contains('open')) {
    renderLog();
  }
}

function renderLog() {
  const frag = document.createDocumentFragment();
  for (const entry of logLines) {
    const div = document.createElement('div');
    if (entry.isErr) div.className = 'log-err';
    div.textContent = entry.text;
    frag.appendChild(div);
  }
  els.diagLog.textContent = '';
  els.diagLog.appendChild(frag);
  els.diagLog.scrollTop = els.diagLog.scrollHeight;
}

function showLockBanner(message) {
  lockBlocked = true;
  if (message) {
    els.lockMessage.textContent = message;
  } else {
    els.lockMessage.textContent =
      'Civilization III is already open in another tab. Close the other tab and reload.';
  }
  els.lockBanner.classList.add('visible');
  els.btnPlay.disabled = true;
  setStatus('Blocked (another tab open)', 'err');
}

function formatBytes(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '-';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

// Track mouse position for HTML popup menu placement
window.addEventListener('mousemove', (e) => {
  lastMousePos.x = e.clientX;
  lastMousePos.y = e.clientY;
}, { passive: true });

// Align #sdl-canvas so Emscripten SDL2 mouse coordinates match the WebGL frame exactly
// across arbitrary aspect ratios, HiDPI DPR, and scaling modes (including Integer).
function alignSdlCanvas(_vpRect, localRect, srcMap) {
  if (!els.sdlCanvas || !localRect || localRect.w <= 0 || localRect.h <= 0) return;
  if (!srcMap || srcMap.dw <= 0 || srcMap.dh <= 0 || srcMap.cw <= 0 || srcMap.ch <= 0) {
    els.sdlCanvas.style.left = '0px';
    els.sdlCanvas.style.top = '0px';
    els.sdlCanvas.style.width = '100%';
    els.sdlCanvas.style.height = '100%';
    return;
  }
  const sx = localRect.w / srcMap.dw;
  const sy = localRect.h / srcMap.dh;
  const left = localRect.x - srcMap.dx * sx;
  const top = localRect.y - srcMap.dy * sy;
  const width = srcMap.cw * sx;
  const height = srcMap.ch * sy;
  els.sdlCanvas.style.left = `${left.toFixed(2)}px`;
  els.sdlCanvas.style.top = `${top.toFixed(2)}px`;
  els.sdlCanvas.style.width = `${width.toFixed(2)}px`;
  els.sdlCanvas.style.height = `${height.toFixed(2)}px`;
}

// Create WebGL presenter on #gl-canvas (SDL2 hardcodes #canvas for events so contexts never collide)
let renderer = null;
try {
  renderer = createWebGLRenderer(els.glCanvas, {
    onLetterboxChange: alignSdlCanvas,
  });
} catch (err) {
  appendLog('[webgl] init failed: ' + (err && err.message ? err.message : err), true);
  setStatus('WebGL unavailable', 'err');
}

// Scaling mode selector
els.scaleSelect.addEventListener('change', () => {
  const mode = els.scaleSelect.value;
  if (renderer) renderer.setScalingMode(mode);
  if (SCALING_MODES.includes(mode)) {
    try { localStorage.setItem('civ3.scale', mode); } catch (_e) {}
  }
  els.sdlCanvas.focus();
});

try {
  const savedScale = localStorage.getItem('civ3.scale');
  if (savedScale && SCALING_MODES.includes(savedScale)) {
    els.scaleSelect.value = savedScale;
    if (renderer) renderer.setScalingMode(savedScale);
  } else {
    els.scaleSelect.value = 'fsr';
    if (renderer) renderer.setScalingMode('fsr');
  }
} catch (_e) {}

// Launch options: resolution (default 1280x800) and skip intro movie toggle
const DEFAULT_RES = '1280x800';
const VALID_RES = new Set([
  '1024x768', '1152x864', '1280x800', '1280x960', '1280x1024',
  '1366x768', '1440x900', '1600x900', '1600x1200', '1920x1080', '1920x1200',
]);

function getSelectedResolution() {
  const raw = (els.resSelect && els.resSelect.value) || DEFAULT_RES;
  const m = /^(\d+)x(\d+)$/.exec(raw);
  if (m) {
    const w = parseInt(m[1], 10);
    const h = parseInt(m[2], 10);
    if (w >= 1024 && w <= 8192 && h >= 768 && h <= 8192) return { w, h, key: `${w}x${h}` };
  }
  return { w: 1280, h: 800, key: DEFAULT_RES };
}

function isSkipIntroEnabled() {
  return !!(els.chkSkipIntro && els.chkSkipIntro.checked);
}

try {
  const savedRes = localStorage.getItem('civ3.resolution');
  if (els.resSelect) {
    if (savedRes && VALID_RES.has(savedRes)) {
      els.resSelect.value = savedRes;
    } else {
      els.resSelect.value = DEFAULT_RES;
    }
  }
  const savedSkip = localStorage.getItem('civ3.skipIntro');
  if (els.chkSkipIntro) {
    els.chkSkipIntro.checked = savedSkip === '1' || savedSkip === 'true';
  }
} catch (_e) {}

if (els.resSelect) {
  els.resSelect.addEventListener('change', () => {
    const { key } = getSelectedResolution();
    try { localStorage.setItem('civ3.resolution', key); } catch (_e) {}
  });
}
if (els.chkSkipIntro) {
  els.chkSkipIntro.addEventListener('change', () => {
    try { localStorage.setItem('civ3.skipIntro', els.chkSkipIntro.checked ? '1' : '0'); } catch (_e) {}
  });
}

// C3X R28 configuration modal (auto-hides gracefully in --no-c3x vanilla builds)
const c3xUI = initC3XConfigUI({
  openBtn: els.btnC3xConfig,
  badgeEl: els.c3xBadge,
  rowEl: els.c3xRow,
});

// Mute toggle
function applyMute() {
  els.btnMute.textContent = muted ? 'Unmute' : 'Mute';
  els.btnMute.classList.toggle('active', muted);
  if (window.Civ3Media && typeof window.Civ3Media.setMuted === 'function') {
    window.Civ3Media.setMuted(muted);
  }
  if (emModule && emModule.hleAudio) {
    try {
      const a = emModule.hleAudio;
      if (typeof a.setMuted === 'function') a.setMuted(muted);
      else if (a.gain && a.gain.gain) a.gain.gain.value = muted ? 0 : 1;
      else if ('muted' in a) a.muted = muted;
    } catch (_e) {}
  }
  for (const el of document.querySelectorAll('audio, video')) {
    el.muted = muted;
  }
}

els.btnMute.addEventListener('click', () => {
  muted = !muted;
  applyMute();
  els.sdlCanvas.focus();
});

// Fullscreen toggle + Keyboard Lock so Escape reaches the game in fullscreen
let escapeLocked = false;
function lockEscapeKey() {
  if (navigator.keyboard && typeof navigator.keyboard.lock === 'function') {
    navigator.keyboard.lock(['Escape']).then(() => {
      escapeLocked = true;
    }).catch(() => {
      escapeLocked = false;
    });
  }
}

function unlockEscapeKey() {
  escapeLocked = false;
  if (navigator.keyboard && typeof navigator.keyboard.unlock === 'function') {
    try { navigator.keyboard.unlock(); } catch (_e) {}
  }
}

function isFullscreen() {
  return !!(document.fullscreenElement || document.webkitFullscreenElement);
}

function toggleFullscreen() {
  if (isFullscreen()) {
    unlockEscapeKey();
    const exit = document.exitFullscreen || document.webkitExitFullscreen;
    if (exit) exit.call(document).catch(() => {});
  } else {
    const req = els.gameStage.requestFullscreen || els.gameStage.webkitRequestFullscreen;
    if (req) {
      req.call(els.gameStage).then(() => {
        lockEscapeKey();
        els.sdlCanvas.focus();
      }).catch(() => {});
    }
  }
}

function onFullscreenChange() {
  const fs = isFullscreen();
  document.body.classList.toggle('in-fullscreen', fs);
  els.btnFullscreen.classList.toggle('active', fs);
  els.btnFullscreen.textContent = fs ? 'Exit Full' : 'Fullscreen';
  if (fs) {
    lockEscapeKey();
    els.sdlCanvas.focus();
  } else {
    unlockEscapeKey();
  }
}

document.addEventListener('fullscreenchange', onFullscreenChange);
document.addEventListener('webkitfullscreenchange', onFullscreenChange);
els.btnFullscreen.addEventListener('click', () => {
  toggleFullscreen();
  els.sdlCanvas.focus();
});

// Context menu prevention
for (const el of [els.gameStage, els.glCanvas, els.sdlCanvas]) {
  el.addEventListener('contextmenu', (e) => e.preventDefault());
}

// Capture-phase keyboard protection (do NOT block F12 or Ctrl+Shift+I)
const BLOCKED_CODES = new Set([
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11',
  'Space', 'Tab', 'Backspace',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'AltLeft', 'AltRight',
]);

window.addEventListener('keydown', (e) => {
  if (!gameStarted) return;
  const tag = e.target && e.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

  // Never block DevTools
  if (e.code === 'F12' || e.key === 'F12') return;
  if (e.ctrlKey && e.shiftKey && (e.code === 'KeyI' || e.key === 'I' || e.key === 'i')) return;

  // Alt+Enter toggles fullscreen on the main-thread user gesture
  if (e.altKey && (e.code === 'Enter' || e.key === 'Enter')) {
    e.preventDefault();
    toggleFullscreen();
    return;
  }

  // While HTML popup menu is open, let it handle navigation keys
  if (els.popupBackdrop.classList.contains('open')) return;

  // Keep Escape from taking default browser action in fullscreen while still
  // letting media_bridge.js and SDL2 deliver VK_ESCAPE to Civ 3.
  if (isFullscreen() && (e.code === 'Escape' || e.key === 'Escape')) {
    e.preventDefault();
    return;
  }

  // Protect Civ3 Ctrl+key shortcuts from browser hijack (Save, Load, Prefs, New, etc.)
  if (e.ctrlKey && !e.shiftKey && !e.altKey) {
    const ctrlGame = new Set(['KeyS', 'KeyL', 'KeyP', 'KeyN', 'KeyA', 'KeyR', 'KeyI']);
    if (ctrlGame.has(e.code)) {
      e.preventDefault();
      return;
    }
  }

  if (BLOCKED_CODES.has(e.code) || BLOCKED_CODES.has(e.key) || e.key === 'Alt') {
    e.preventDefault();
  }
}, true);

// Acquire single-tab lock held for tab lifetime
function acquireTabLock() {
  if (!navigator.locks || typeof navigator.locks.request !== 'function') {
    appendLog('[lock] navigator.locks unavailable; skipping client-side tab lock', true);
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    navigator.locks.request(LOCK_NAME, { ifAvailable: true }, (lock) => {
      if (!lock) {
        resolve(false);
        return;
      }
      resolve(true);
      // Keep the lock held for the lifetime of this tab
      return new Promise(() => {});
    }).catch((err) => {
      appendLog('[lock] request error: ' + err, true);
      resolve(true);
    });
  });
}

// Unlock Web Audio and prime silent media elements on user gesture
function unlockAudioAndMedia() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => {});
      }
      const buf = audioCtx.createBuffer(1, 1, 22050);
      const src = audioCtx.createBufferSource();
      src.buffer = buf;
      src.connect(audioCtx.destination);
      src.start(0);
    }
  } catch (_e) {}

  try {
    const a = document.createElement('audio');
    a.muted = true;
    a.volume = 0;
    const pa = a.play();
    if (pa && typeof pa.catch === 'function') pa.catch(() => {});
    a.pause();
  } catch (_e) {}

  try {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    const pv = v.play();
    if (pv && typeof pv.catch === 'function') pv.catch(() => {});
    v.pause();
  } catch (_e) {}
}

// Wasm memory helpers (never cache TypedArrays across memory.grow)
function getWasmBuffer() {
  if (emModule && emModule.wasmMemory && emModule.wasmMemory.buffer) {
    return emModule.wasmMemory.buffer;
  }
  if (emModule && emModule.HEAPU8 && emModule.HEAPU8.buffer) {
    return emModule.HEAPU8.buffer;
  }
  return null;
}

function getHeapU8() {
  if (emModule && emModule.HEAPU8 && emModule.HEAPU8.byteLength > 0) {
    return emModule.HEAPU8;
  }
  const buf = getWasmBuffer();
  return buf ? new Uint8Array(buf) : null;
}

function getHeap32() {
  if (emModule && emModule.HEAP32 && emModule.HEAP32.byteLength > 0) {
    return emModule.HEAP32;
  }
  const buf = getWasmBuffer();
  return buf ? new Int32Array(buf) : null;
}

function allocUtf8(str) {
  const s = String(str ?? '');
  const bytes = utf8Enc.encode(s);
  const ptr = emModule._malloc(bytes.length + 1);
  if (!ptr) throw new Error('Wasm _malloc failed for ' + (bytes.length + 1) + ' bytes');
  const u8 = getHeapU8();
  u8.set(bytes, ptr >>> 0);
  u8[(ptr >>> 0) + bytes.length] = 0;
  return { ptr, len: bytes.length };
}

function notifySaveChange(relPath, size, deleted) {
  if (!emModule || typeof emModule._civ3_notify_save_change !== 'function') return;
  if (typeof emModule._malloc !== 'function' || typeof emModule._free !== 'function') return;
  const { ptr } = allocUtf8(relPath);
  try {
    emModule._civ3_notify_save_change(ptr, size >>> 0, deleted ? 1 : 0);
  } finally {
    emModule._free(ptr);
  }
}

// io_worker.js RPC helper
function handleWorkerMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'OPFS_LOCK_ERROR') {
    showLockBanner(msg.message);
    return;
  }
  if (msg.stats) lastWorkerStats = msg.stats;
  if (msg.type === 'STATS' || msg.type === 'GET_STATS_DONE') {
    lastWorkerStats = msg.stats || msg;
  }

  // Match by reqId first if echoed by io_worker
  if (msg.reqId !== undefined && pendingWorkerReqs.has(msg.reqId)) {
    const entry = pendingWorkerReqs.get(msg.reqId);
    pendingWorkerReqs.delete(msg.reqId);
    clearTimeout(entry.timer);
    if (msg.error) entry.reject(new Error(msg.error));
    else entry.resolve(msg);
    return;
  }

  // Fallback FIFO match by expected response type
  for (const [id, entry] of pendingWorkerReqs) {
    if (entry.expectTypes.includes(msg.type)) {
      pendingWorkerReqs.delete(id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error));
      else entry.resolve(msg);
      return;
    }
  }
}

function workerCall(payload, expectTypes, timeoutMs = 15000, transfer = undefined) {
  if (!ioWorker) return Promise.reject(new Error('io_worker not initialized'));
  const reqId = nextReqId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingWorkerReqs.delete(reqId);
      reject(new Error(`io_worker timeout waiting for ${payload.type}`));
    }, timeoutMs);
    pendingWorkerReqs.set(reqId, { resolve, reject, timer, expectTypes });
    ioWorker.postMessage({ ...payload, reqId }, transfer || []);
  });
}

// HTML Popup Menu (Module.hlePopupMenu)
let popupChoicePtr = 0;

function closePopupMenu(choiceId) {
  els.popupBackdrop.classList.remove('open');
  els.popupBackdrop.textContent = '';
  if (popupChoicePtr) {
    const h32 = getHeap32();
    const buf = getWasmBuffer();
    if (h32) {
      const idx = popupChoicePtr >>> 2;
      if (typeof SharedArrayBuffer !== 'undefined' && buf instanceof SharedArrayBuffer && typeof Atomics !== 'undefined') {
        Atomics.store(h32, idx, choiceId | 0);
      } else {
        h32[idx] = choiceId | 0;
      }
    }
    popupChoicePtr = 0;
  }
  els.sdlCanvas.focus();
}

function buildPopupElement(items, x, y, depth = 0) {
  const menu = document.createElement('div');
  menu.className = 'popup-menu';
  menu.dataset.depth = String(depth);

  let activeSub = null;
  const closeSub = () => {
    if (activeSub) {
      activeSub.remove();
      activeSub = null;
    }
  };

  for (const it of items) {
    if (!it) {
      const sep = document.createElement('div');
      sep.className = 'popup-sep';
      menu.appendChild(sep);
      continue;
    }
    const row = document.createElement('div');
    const usable = !!(it.sub && it.sub.length) || it.id > 0;
    row.className = 'popup-item' + (usable ? '' : ' disabled');

    const chk = document.createElement('span');
    chk.className = 'popup-check';
    chk.textContent = it.checked ? '\u2713' : '';

    const lbl = document.createElement('span');
    lbl.className = 'popup-label';
    lbl.textContent = it.label || '';

    row.appendChild(chk);
    row.appendChild(lbl);

    if (it.hint) {
      const hint = document.createElement('span');
      hint.className = 'popup-hint';
      hint.textContent = it.hint;
      row.appendChild(hint);
    }
    if (it.sub && it.sub.length) {
      const arrow = document.createElement('span');
      arrow.className = 'popup-hint';
      arrow.textContent = '\u25B6';
      row.appendChild(arrow);
    }

    row.addEventListener('mouseenter', () => {
      closeSub();
      if (it.sub && it.sub.length) {
        const rr = row.getBoundingClientRect();
        activeSub = buildPopupElement(it.sub, rr.right - 2, rr.top - 4, depth + 1);
        els.popupBackdrop.appendChild(activeSub);
      }
    });

    row.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!usable) return;
      if (it.sub && it.sub.length) {
        const rr = row.getBoundingClientRect();
        closeSub();
        activeSub = buildPopupElement(it.sub, rr.right - 2, rr.top - 4, depth + 1);
        els.popupBackdrop.appendChild(activeSub);
        return;
      }
      closePopupMenu(it.id);
    });

    menu.appendChild(row);
  }

  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - 220))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - 160))}px`;
  return menu;
}

function showPopupMenu(jsonStr, choicePtr) {
  let items = [];
  try {
    items = JSON.parse(jsonStr);
  } catch (err) {
    appendLog('[menu] bad JSON: ' + err, true);
  }
  if (!Array.isArray(items) || items.length === 0) {
    popupChoicePtr = choicePtr >>> 0;
    closePopupMenu(-1);
    return;
  }
  popupChoicePtr = choicePtr >>> 0;
  els.popupBackdrop.textContent = '';
  const root = buildPopupElement(items, lastMousePos.x, lastMousePos.y, 0);
  els.popupBackdrop.appendChild(root);
  els.popupBackdrop.classList.add('open');

  // Clamp after layout
  requestAnimationFrame(() => {
    const r = root.getBoundingClientRect();
    if (r.right > window.innerWidth - 4) root.style.left = `${Math.max(4, window.innerWidth - r.width - 4)}px`;
    if (r.bottom > window.innerHeight - 4) root.style.top = `${Math.max(4, window.innerHeight - r.height - 4)}px`;
  });
}

els.popupBackdrop.addEventListener('mousedown', (e) => {
  if (e.target === els.popupBackdrop) closePopupMenu(-1);
});

window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && els.popupBackdrop.classList.contains('open')) {
    e.preventDefault();
    e.stopPropagation();
    closePopupMenu(-1);
  }
}, true);

// Saves Drawer
function normalizeSavesList(res) {
  const raw = res && (res.saves ?? res.files ?? res.list ?? res.savesJson);
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch (_e) { return []; }
  }
  return Array.isArray(raw) ? raw : [];
}

function renderSaves(items) {
  els.savesList.textContent = '';
  if (!items || items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'save-empty';
    empty.textContent = 'No save files in /civ3/save/ yet.';
    els.savesList.appendChild(empty);
    return;
  }

  for (const item of items) {
    const relPath = typeof item === 'string' ? item : (item.relPath || item.path || item.name || '');
    if (!relPath) continue;
    const size = typeof item === 'object' ? (item.size ?? -1) : -1;
    const mtime = typeof item === 'object' && item.mtime ? new Date(item.mtime).toLocaleString() : '';

    const row = document.createElement('div');
    row.className = 'save-item';

    const info = document.createElement('div');
    info.className = 'save-info';
    const pEl = document.createElement('div');
    pEl.className = 'save-path';
    pEl.textContent = relPath;
    const mEl = document.createElement('div');
    mEl.className = 'save-meta';
    mEl.textContent = [size >= 0 ? formatBytes(size) : '', mtime].filter(Boolean).join(' \u00b7 ');
    info.appendChild(pEl);
    info.appendChild(mEl);

    const btnExp = document.createElement('button');
    btnExp.className = 'tb-btn';
    btnExp.type = 'button';
    btnExp.textContent = 'Export';
    btnExp.addEventListener('click', () => exportSave(relPath));

    const btnDel = document.createElement('button');
    btnDel.className = 'tb-btn';
    btnDel.type = 'button';
    btnDel.textContent = 'Delete';
    btnDel.addEventListener('click', () => deleteSave(relPath));

    row.appendChild(info);
    row.appendChild(btnExp);
    row.appendChild(btnDel);
    els.savesList.appendChild(row);
  }
}

async function refreshSaves() {
  if (!ioWorker) return;
  try {
    const res = await workerCall({ type: 'LIST_SAVES' }, ['LIST_SAVES_DONE', 'SAVES_LIST', 'LIST_SAVES']);
    renderSaves(normalizeSavesList(res));
  } catch (err) {
    appendLog('[saves] list failed: ' + err.message, true);
  }
}

async function exportSave(relPath) {
  if (!ioWorker) return;
  try {
    const res = await workerCall(
      { type: 'EXPORT_SAVE', relPath },
      ['EXPORT_SAVE_DONE', 'EXPORT_SAVE']
    );
    const data = res.data || res.bytes;
    if (!data) throw new Error('empty export payload');
    const blob = new Blob([data], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = relPath.split('/').pop() || 'save.sav';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  } catch (err) {
    appendLog('[saves] export failed: ' + err.message, true);
  }
}

async function importSaveFile(file) {
  if (!ioWorker || !file) return;
  try {
    const buf = new Uint8Array(await file.arrayBuffer());
    const name = file.name;
    const relPath = /\.ini$/i.test(name) ? `Conquests/${name}` : `Conquests/Saves/${name}`;
    const size = buf.byteLength;
    await workerCall(
      { type: 'IMPORT_SAVE', relPath, data: buf },
      ['IMPORT_SAVE_DONE', 'IMPORT_SAVE'],
      15000,
      [buf.buffer]
    );
    notifySaveChange(relPath, size, 0);
    appendLog(`[saves] imported ${relPath} (${formatBytes(size)})`);
    await refreshSaves();
  } catch (err) {
    appendLog('[saves] import failed: ' + err.message, true);
  }
}

async function deleteSave(relPath) {
  if (!ioWorker) return;
  try {
    await workerCall({ type: 'DELETE_SAVE', relPath }, ['DELETE_SAVE_DONE', 'DELETE_SAVE']);
    notifySaveChange(relPath, 0, 1);
    appendLog(`[saves] deleted ${relPath}`);
    await refreshSaves();
  } catch (err) {
    appendLog('[saves] delete failed: ' + err.message, true);
  }
}

function setDrawer(drawer, btn, open) {
  drawer.classList.toggle('open', open);
  btn.classList.toggle('active', open);
  if (open && drawer === els.savesDrawer) {
    els.diagDrawer.classList.remove('open');
    els.btnDiag.classList.remove('active');
    refreshSaves();
  } else if (open && drawer === els.diagDrawer) {
    els.savesDrawer.classList.remove('open');
    els.btnSaves.classList.remove('active');
    renderLog();
    pollDiagnostics();
  }
  updateDiagTimer();
}

els.btnSaves.addEventListener('click', () => setDrawer(els.savesDrawer, els.btnSaves, !els.savesDrawer.classList.contains('open')));
els.btnSavesClose.addEventListener('click', () => setDrawer(els.savesDrawer, els.btnSaves, false));
els.btnSaveRefresh.addEventListener('click', refreshSaves);
els.btnSaveImport.addEventListener('click', () => els.saveFileInput.click());
els.saveFileInput.addEventListener('change', async () => {
  const f = els.saveFileInput.files && els.saveFileInput.files[0];
  els.saveFileInput.value = '';
  if (f) await importSaveFile(f);
});

els.btnDiag.addEventListener('click', () => setDrawer(els.diagDrawer, els.btnDiag, !els.diagDrawer.classList.contains('open')));
els.btnDiagClose.addEventListener('click', () => setDrawer(els.diagDrawer, els.btnDiag, false));
els.btnLogClear.addEventListener('click', () => {
  logLines.length = 0;
  renderLog();
});

// Diagnostics readout
function readPackBytes(stats, key) {
  if (!stats) return null;
  if (stats.packBytes && typeof stats.packBytes === 'object') {
    if (typeof stats.packBytes[key] === 'number') return stats.packBytes[key];
    if (typeof stats.packBytes[key + '.pack'] === 'number') return stats.packBytes[key + '.pack'];
  }
  if (stats.packs && typeof stats.packs === 'object') {
    const p = stats.packs[key] || stats.packs[key + '.pack'];
    if (typeof p === 'number') return p;
    if (p && typeof p.bytesFetched === 'number') return p.bytesFetched;
    if (p && typeof p.bytes === 'number') return p.bytes;
  }
  if (key === 'core') {
    for (const k of ['coreBytesFetched', 'coreBytes', 'core_bytes']) {
      if (typeof stats[k] === 'number') return stats[k];
    }
  }
  if (key === 'scenarios') {
    for (const k of ['scenariosBytesFetched', 'scenariosBytes', 'scenarios_bytes']) {
      if (typeof stats[k] === 'number') return stats[k];
    }
  }
  return null;
}

function getStatsSnapshot() {
  const buf = getWasmBuffer();
  const wasmMemMB = buf ? buf.byteLength / (1024 * 1024) : 0;
  const jsHeapMB = performance && performance.memory
    ? performance.memory.usedJSHeapSize / (1024 * 1024)
    : null;
  const st = lastWorkerStats || {};
  const cacheHits = st.cacheHits ?? st.hits ?? null;
  const cacheMisses = st.cacheMisses ?? st.misses ?? null;
  const coreBytes = readPackBytes(st, 'core');
  const scenariosBytes = readPackBytes(st, 'scenarios');
  const webgl = renderer ? renderer.getStats() : null;
  const media = window.Civ3Media && typeof window.Civ3Media.getStatus === 'function'
    ? window.Civ3Media.getStatus()
    : null;

  return {
    isSecureContext: !!window.isSecureContext,
    crossOriginIsolated: !!window.crossOriginIsolated,
    wasmMemMB,
    jsHeapMB,
    cacheHits,
    cacheMisses,
    coreBytes,
    scenariosBytes,
    webgl,
    media,
    workerStats: lastWorkerStats,
    runtimeReady,
    gameStarted,
  };
}

function renderDiagnostics() {
  const s = getStatsSnapshot();
  els.dSecure.textContent = String(s.isSecureContext);
  els.dIsolated.textContent = String(s.crossOriginIsolated);
  els.dWasmMem.textContent = s.wasmMemMB > 0 ? `${s.wasmMemMB.toFixed(1)} MiB` : '-';
  els.dJsHeap.textContent = s.jsHeapMB !== null ? `${s.jsHeapMB.toFixed(1)} MiB` : 'n/a';
  els.dCache.textContent = (s.cacheHits !== null || s.cacheMisses !== null)
    ? `${s.cacheHits ?? 0} / ${s.cacheMisses ?? 0}`
    : '-';
  els.dCoreBytes.textContent = s.coreBytes !== null ? formatBytes(s.coreBytes) : '-';
  els.dScenBytes.textContent = s.scenariosBytes !== null ? formatBytes(s.scenariosBytes) : '-';
  if (s.webgl) {
    const fps = Number(s.webgl.presentFps || 0).toFixed(1);
    const avg = Math.round(Number(s.webgl.avgGapMs || 0));
    const max = Math.round(Number(s.webgl.maxGapMs || 0));
    const dirty = Math.round(Number(s.webgl.dirtyPct ?? 100));
    els.dWebgl.textContent = `${s.webgl.backend} \u00b7 ${s.webgl.framesPresented} / ${s.webgl.drawsCompleted} \u00b7 ${fps} fps (${avg}/${max}ms) \u00b7 dirty ${dirty}%`;
    els.dRes.textContent = `${s.webgl.width}x${s.webgl.height} (${s.webgl.bpp}bpp) @ ${s.webgl.dpr.toFixed(2)}x \u00b7 ${s.webgl.scalingMode}`;
  }
  if (els.dMusic) {
    const tracks = s.media && Array.isArray(s.media.music) ? s.media.music : [];
    if (tracks.length === 0) {
      els.dMusic.textContent = 'idle (0 tracks)';
    } else {
      const t = tracks[tracks.length - 1];
      els.dMusic.textContent = `${t.src || '-'} · ${Number(t.currentTime || 0).toFixed(1)}s · ${t.paused ? 'paused' : 'playing'}`;
    }
  }
}

async function pollDiagnostics() {
  renderDiagnostics();
  if (!ioWorker) return;
  try {
    const res = await workerCall({ type: 'GET_STATS' }, ['GET_STATS_DONE', 'STATS', 'GET_STATS'], 4000);
    if (res && res.stats) lastWorkerStats = res.stats;
    renderDiagnostics();
  } catch (_e) {}
}

function updateDiagTimer() {
  const open = els.diagDrawer.classList.contains('open');
  if (open && !diagTimer) {
    diagTimer = window.setInterval(pollDiagnostics, 2000);
  } else if (!open && diagTimer) {
    window.clearInterval(diagTimer);
    diagTimer = 0;
  }
}

// Load Emscripten script dynamically
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.body.appendChild(s);
  });
}

// Main start sequence
async function startGame() {
  if (gameStarted || lockBlocked) return;
  gameStarted = true;
  els.btnPlay.disabled = true;

  try {
    unlockAudioAndMedia();
    setStatus('Loading manifest...', 'loading');
    setProgress('Fetching /assets/manifest.json...');

    const mResp = await fetch('/assets/manifest.json', { cache: 'no-store' });
    if (!mResp.ok) {
      throw new Error(`manifest.json HTTP ${mResp.status}`);
    }
    const manifestJson = await mResp.text();
    const manifest = JSON.parse(manifestJson);

    setProgress('Starting I/O worker & OPFS cache...');
    ioWorker = new Worker('/io_worker.js');
    ioWorker.addEventListener('message', (ev) => handleWorkerMessage(ev.data));
    ioWorker.addEventListener('error', (err) => {
      appendLog('[io_worker] error: ' + (err.message || err), true);
      setStatus('I/O worker error', 'err');
    });

    const initDone = await workerCall(
      { type: 'INIT', manifest },
      ['INIT_DONE'],
      30000
    );
    if (lockBlocked) return;

    const savesJson = typeof initDone.savesJson === 'string'
      ? initDone.savesJson
      : JSON.stringify(initDone.savesJson || []);

    setProgress('Initializing WebAssembly runtime...');

    const Module = {
      canvas: els.sdlCanvas,
      locateFile: (path) => `/build/${path}`,
      print: (text) => {
        console.log(text);
        appendLog(text, false);
      },
      printErr: (text) => {
        console.error(text);
        appendLog(text, true);
      },
      onAbort: (what) => {
        try {
          if (Module && typeof Module._emscripten_html5_remove_all_event_listeners === 'function') {
            Module._emscripten_html5_remove_all_event_listeners();
          }
        } catch {}
        appendLog('[wasm abort] ' + what, true);
        setStatus('Runtime aborted', 'err');
      },
      onExit: (code) => {
        try {
          if (Module && typeof Module._emscripten_html5_remove_all_event_listeners === 'function') {
            Module._emscripten_html5_remove_all_event_listeners();
          }
        } catch {}
        appendLog('[wasm exit] code=' + code, code !== 0);
        setStatus(code === 0 ? 'Exited' : `Exited (${code})`, code === 0 ? 'ok' : 'err');
      },
      hlePresent: (fbPtr, w, h, bpp, dx, dy, dw, dh, mode, cw, ch) => {
        if (!renderer) return;
        const u8 = getHeapU8();
        if (u8) renderer.present(u8, fbPtr, w, h, bpp, dx, dy, dw, dh, mode, cw, ch);
      },
      hlePresentRect: (fbPtr, w, h, bpp, rx, ry, rw, rh, dx, dy, dw, dh, mode, cw, ch) => {
        if (!renderer) return;
        const u8 = getHeapU8();
        if (u8 && renderer.presentRect) {
          renderer.presentRect(u8, fbPtr, w, h, bpp, rx, ry, rw, rh, dx, dy, dw, dh, mode, cw, ch);
        }
      },
      hleMenu: (open) => {
        els.glCanvas.style.visibility = open ? 'hidden' : 'visible';
      },
      hlePopupMenu: (jsonStr, choicePtr) => {
        showPopupMenu(jsonStr, choicePtr);
      },
      civ3AttachVfsRpc: (hdrPtr, dataPtr, dataCap) => {
        if (!ioWorker) return;
        const sab = getWasmBuffer();
        if (!sab) {
          appendLog('[vfs] civ3AttachVfsRpc called with no wasm memory buffer', true);
          return;
        }
        ioWorker.postMessage({
          type: 'ATTACH_RPC',
          sab,
          hdrOff: hdrPtr >>> 0,
          dataOff: dataPtr >>> 0,
          dataCap: dataCap >>> 0,
        });
      },
      onRuntimeInitialized: () => {
        runtimeReady = true;
        try {
          if (typeof Module._civ3_set_launch_opts === 'function') {
            const { w, h } = getSelectedResolution();
            const skip = isSkipIntroEnabled() ? 1 : 0;
            Module._civ3_set_launch_opts(w, h, skip);
          }
          if (typeof Module._civ3_set_c3x_config === 'function') {
            const iniText = c3xUI.getCustomIniText();
            const c = allocUtf8(iniText);
            try {
              Module._civ3_set_c3x_config(c.ptr, c.len);
            } finally {
              Module._free(c.ptr);
            }
          }
          if (typeof Module._civ3_init_vfs === 'function') {
            const m = allocUtf8(manifestJson);
            const s = allocUtf8(savesJson);
            try {
              Module._civ3_init_vfs(m.ptr, m.len, s.ptr, s.len);
            } finally {
              Module._free(m.ptr);
              Module._free(s.ptr);
            }
          }
          setStatus('Running', 'ok');
          els.startGate.classList.add('hidden');
          els.sdlCanvas.focus();
          applyMute();
          renderDiagnostics();
        } catch (err) {
          appendLog('[init_vfs] failed: ' + (err && err.message ? err.message : err), true);
          setStatus('VFS init failed', 'err');
        }
      },
    };

    if (window.Civ3Media && typeof window.Civ3Media.install === 'function') {
      window.Civ3Media.install(Module, {
        container: els.gameStage,
        getLetterboxRect: () => (renderer ? renderer.getLetterboxRect() : null),
        isMuted: () => muted,
      });
    }

    emModule = Module;
    window.Module = Module;

    const scriptPath = USE_HARNESS ? '/build/civ3_harness.js' : '/build/civ3_wasm.js';
    setProgress(`Loading ${scriptPath}...`);
    await loadScript(scriptPath);
  } catch (err) {
    gameStarted = false;
    els.btnPlay.disabled = false;
    const msg = err && err.message ? err.message : String(err);
    appendLog('[start] ' + msg, true);
    setProgress('Error: ' + msg);
    setStatus('Failed to start', 'err');
  }
}

// Expose live debug handle for automated verification
window.civ3Debug = {
  get Module() { return emModule; },
  get ioWorker() { return ioWorker; },
  renderer,
  c3xUI,
  getStats: getStatsSnapshot,
};

// Boot sequence
function flushWorkerStorage() {
  if (ioWorker) {
    try { ioWorker.postMessage({ type: 'FLUSH_ALL' }); } catch (_e) {}
  }
}
window.addEventListener('pagehide', flushWorkerStorage);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushWorkerStorage();
});

els.btnPlay.addEventListener('click', startGame);
updateEnvChecks();

(async () => {
  const gotLock = await acquireTabLock();
  if (!gotLock) {
    showLockBanner();
    return;
  }
  if (AUTOSTART) {
    startGame();
  }
})();
