/*
 * io_worker.js - Single OPFS SyncAccessHandle owner + HTTP Range block cache
 * for the Civ3 Conquests WebAssembly VFS.
 *
 * Runs strictly as a Dedicated Worker. No other thread touches OPFS.
 */

'use strict';

// SAB RPC header layout (16 x int32 = 64 bytes)
const HDR_REQ_SEQ  = 0;
const HDR_RESP_SEQ = 1;
const HDR_OP       = 2;
const HDR_ARG0     = 3; // pack_id or slot
const HDR_ARG1     = 4; // offset_lo (or block_idx for READ_BLOCK)
const HDR_ARG2     = 5; // offset_hi
const HDR_ARG3     = 6; // len
const HDR_STATUS   = 7; // 0 = ok, -errno
const HDR_RET_LEN  = 8;
const HDR_PATH_LEN = 9;

// RPC ops
const OP_READ_BLOCK  = 1;
const OP_READ_SAVE   = 2;
const OP_WRITE_SAVE  = 3;
const OP_TRUNC_SAVE  = 4;
const OP_UNLINK_SAVE = 5;
const OP_RENAME_SAVE = 6;
const OP_MKDIR_SAVE  = 7;
const OP_LIST_SAVES  = 8;
const OP_SYNC_META   = 9;
const OP_FLUSH_SAVE  = 10;

// POSIX errno values (Wasm/musl compatible)
const ENOENT  = 44;
const EIO     = 29;
const EINVAL  = 28;
const ENOSPC  = 51;
const EISDIR  = 31;
const ENOTDIR = 54;
const EEXIST  = 20;

const MAX_SAVE_HANDLES = 16;
const META_MAGIC = 0x4333564D; // 'C3VM'
const META_VERSION = 1;
const HEADER_LEN = 64 + 8 + 4; // sha256(64) + nextSlot(u32) + entryCount(u32)

const textEnc = new TextEncoder();
const textDec = new TextDecoder();

let g_manifest = null;
let g_packs = new Map(); // pack_id (number) -> { id, url, block_size, size }
let g_rootDir = null;
let g_cacheDir = null;
let g_saveDir = null;
let g_slabHandle = null;
let g_metaHandle = null;
let g_slabMap = new Map(); // key `${packId}:${blockIdx}` -> slot (u32)
let g_nextSlot = 0;
let g_slabDirty = false;
let g_metaDirty = false;
let g_dirtySlabsSinceFlush = 0;
let g_flushTimer = 0;
let g_saveFlushTimer = 0;
let g_opfsReady = false;
let g_blockScratch = new Uint8Array(262144);

// LRU cache of open save SyncAccessHandles: relPath (lowercase) -> { handle, path, lastUsed, dirty }
let g_saveHandles = new Map();
let g_lruTick = 0;

// SAB attachment
let g_sab = null;
let g_hdrOff = 0;
let g_dataOff = 0;
let g_dataCap = 0;
let g_hdrI32 = null;
let g_memU8 = null;
let g_rpcLoopActive = false;
let g_rpcGeneration = 0;

// In-flight block fetch dedup
let g_inFlightBlocks = new Map();

// Telemetry
const g_stats = {
  cacheHits: 0,
  cacheMisses: 0,
  coreBytesFetched: 0,
  scenariosBytesFetched: 0,
  totalBytesOnDisk: 0,
  slabFlushes: 0,
  saveFlushes: 0,
  rpcCount: 0,
};

function notifyLockError(err) {
  self.postMessage({
    type: 'OPFS_LOCK_ERROR',
    message: err && err.message ? String(err.message) : String(err),
  });
}

function normalizeRelPath(p) {
  const clean = String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  const out = [];
  for (const part of clean.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length) out.pop();
    } else {
      out.push(part);
    }
  }
  return out.join('/');
}

function errnoFromError(err) {
  if (!err) return -EIO;
  const name = err.name || '';
  if (name === 'NotFoundError') return -ENOENT;
  if (name === 'TypeMismatchError') return -EISDIR;
  if (name === 'QuotaExceededError') return -ENOSPC;
  if (name === 'NoModificationAllowedError') {
    notifyLockError(err);
    return -EIO;
  }
  return -EIO;
}

async function openRootOPFS() {
  try {
    if (navigator.storage && typeof navigator.storage.persist === 'function') {
      await navigator.storage.persist().catch(() => false);
    }
  } catch {
    // best effort
  }
  const opfsRoot = await navigator.storage.getDirectory();
  g_rootDir = await opfsRoot.getDirectoryHandle('civ3', { create: true });
  g_cacheDir = await g_rootDir.getDirectoryHandle('cache', { create: true });
  g_saveDir = await g_rootDir.getDirectoryHandle('save', { create: true });
}

async function resetCacheStorage() {
  closeCacheHandles();
  try {
    await g_cacheDir.removeEntry('meta.bin');
  } catch {}
  try {
    await g_cacheDir.removeEntry('slab.dat');
  } catch {}
  g_slabMap.clear();
  g_nextSlot = 0;
  g_slabDirty = false;
  g_metaDirty = false;
  g_dirtySlabsSinceFlush = 0;
}

function flushCacheNow() {
  if (g_flushTimer) {
    clearTimeout(g_flushTimer);
    g_flushTimer = 0;
  }
  let flushed = false;
  if (g_slabDirty && g_slabHandle) {
    try {
      g_slabHandle.flush();
      g_slabDirty = false;
      flushed = true;
    } catch {}
  }
  if (g_metaDirty && g_metaHandle) {
    persistMeta();
    flushed = true;
  }
  if (flushed) g_stats.slabFlushes++;
  g_dirtySlabsSinceFlush = 0;
}

function scheduleCacheFlush() {
  if (g_dirtySlabsSinceFlush >= 64) {
    flushCacheNow();
    return;
  }
  if (!g_flushTimer) {
    g_flushTimer = setTimeout(() => {
      g_flushTimer = 0;
      flushCacheNow();
    }, 1500);
  }
}

function flushDirtySavesNow() {
  if (g_saveFlushTimer) {
    clearTimeout(g_saveFlushTimer);
    g_saveFlushTimer = 0;
  }
  for (const ent of g_saveHandles.values()) {
    if (ent.dirty) {
      try {
        ent.handle.flush();
        ent.dirty = false;
        g_stats.saveFlushes++;
      } catch {}
    }
  }
}

function scheduleSaveFlush() {
  if (!g_saveFlushTimer) {
    g_saveFlushTimer = setTimeout(() => {
      g_saveFlushTimer = 0;
      flushDirtySavesNow();
    }, 1000);
  }
}

function flushAllNow() {
  flushCacheNow();
  flushDirtySavesNow();
}

function closeCacheHandles() {
  if (g_flushTimer) {
    clearTimeout(g_flushTimer);
    g_flushTimer = 0;
  }
  if (g_slabHandle) {
    if (g_slabDirty) { try { g_slabHandle.flush(); g_slabDirty = false; } catch {} }
    try { g_slabHandle.close(); } catch {}
    g_slabHandle = null;
  }
  if (g_metaHandle) {
    if (g_metaDirty) { try { persistMeta(); } catch {} }
    try { g_metaHandle.close(); } catch {}
    g_metaHandle = null;
  }
}

async function openCacheHandles() {
  const metaFile = await g_cacheDir.getFileHandle('meta.bin', { create: true });
  g_metaHandle = await metaFile.createSyncAccessHandle();

  const slabFile = await g_cacheDir.getFileHandle('slab.dat', { create: true });
  g_slabHandle = await slabFile.createSyncAccessHandle();
}

function loadMetaFromHandle(expectedSha) {
  const sz = g_metaHandle.getSize();
  if (sz < 8 + HEADER_LEN) return false;
  const buf = new Uint8Array(sz);
  g_metaHandle.read(buf, { at: 0 });
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = dv.getUint32(0, true);
  const ver = dv.getUint32(4, true);
  if (magic !== META_MAGIC || ver !== META_VERSION) return false;
  const shaBytes = buf.subarray(8, 8 + 64);
  const savedSha = textDec.decode(shaBytes).replace(/\0+$/, '');
  if (savedSha !== expectedSha) return false;

  const nextSlot = dv.getUint32(8 + 64, true);
  const count = dv.getUint32(8 + 68, true);
  const expectedSize = 8 + HEADER_LEN + count * 12;
  if (sz < expectedSize) return false;

  g_slabMap.clear();
  let off = 8 + HEADER_LEN;
  for (let i = 0; i < count; i++) {
    const packId = dv.getUint32(off, true);
    const blockIdx = dv.getUint32(off + 4, true);
    const slot = dv.getUint32(off + 8, true);
    g_slabMap.set(`${packId}:${blockIdx}`, slot);
    off += 12;
  }
  g_nextSlot = nextSlot;
  g_metaDirty = false;
  return true;
}

function persistMeta() {
  if (!g_metaHandle || !g_manifest) return;
  const count = g_slabMap.size;
  const total = 8 + HEADER_LEN + count * 12;
  const buf = new Uint8Array(total);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, META_MAGIC, true);
  dv.setUint32(4, META_VERSION, true);
  const shaBytes = textEnc.encode((g_manifest.sha256 || '').slice(0, 64));
  buf.set(shaBytes, 8);
  dv.setUint32(8 + 64, g_nextSlot, true);
  dv.setUint32(8 + 68, count, true);
  let off = 8 + HEADER_LEN;
  for (const [k, slot] of g_slabMap.entries()) {
    const sep = k.indexOf(':');
    const packId = Number.parseInt(k.slice(0, sep), 10);
    const blockIdx = Number.parseInt(k.slice(sep + 1), 10);
    dv.setUint32(off, packId >>> 0, true);
    dv.setUint32(off + 4, blockIdx >>> 0, true);
    dv.setUint32(off + 8, slot >>> 0, true);
    off += 12;
  }
  g_metaHandle.truncate(total);
  g_metaHandle.write(buf, { at: 0 });
  g_metaHandle.flush();
  g_metaDirty = false;
  updateDiskStats();
}

function updateDiskStats() {
  try {
    const slabSz = g_slabHandle ? g_slabHandle.getSize() : 0;
    const metaSz = g_metaHandle ? g_metaHandle.getSize() : 0;
    g_stats.totalBytesOnDisk = slabSz + metaSz;
  } catch {
    // ignore
  }
}

async function initWorker(manifest) {
  g_manifest = manifest || { version: 1, sha256: '', packs: [] };
  g_packs.clear();
  for (const p of g_manifest.packs || []) {
    g_packs.set(Number(p.id), {
      id: Number(p.id),
      url: p.url,
      block_size: Number(p.block_size) || 262144,
      size: Number(p.size) || 0,
    });
  }

  try {
    await openRootOPFS();
    await openCacheHandles();
    const ok = loadMetaFromHandle(g_manifest.sha256 || '');
    if (!ok) {
      await resetCacheStorage();
      await openCacheHandles();
      persistMeta();
    }
    updateDiskStats();
    g_opfsReady = true;
  } catch (err) {
    if (err && err.name === 'NoModificationAllowedError') {
      notifyLockError(err);
    }
    throw err;
  }

  const saves = await listSavesRecursive();
  self.postMessage({
    type: 'INIT_DONE',
    savesJson: JSON.stringify(saves),
    stats: { ...g_stats },
  });
}

// ---- Save handle LRU management ----
function closeSaveHandleKey(key) {
  const entry = g_saveHandles.get(key);
  if (!entry) return;
  g_saveHandles.delete(key);
  if (entry.dirty) {
    try { entry.handle.flush(); g_stats.saveFlushes++; } catch {}
  }
  try { entry.handle.close(); } catch {}
}

function closeSaveHandlesUnder(relPath) {
  const norm = normalizeRelPath(relPath).toLowerCase();
  const prefix = norm + '/';
  for (const key of Array.from(g_saveHandles.keys())) {
    if (key === norm || key.startsWith(prefix)) {
      closeSaveHandleKey(key);
    }
  }
}

function evictSaveHandleIfNeeded() {
  while (g_saveHandles.size >= MAX_SAVE_HANDLES) {
    let oldestKey = null;
    let oldestTick = Infinity;
    for (const [k, v] of g_saveHandles.entries()) {
      if (v.lastUsed < oldestTick) {
        oldestTick = v.lastUsed;
        oldestKey = k;
      }
    }
    if (oldestKey === null) break;
    closeSaveHandleKey(oldestKey);
  }
}

async function resolveDir(relDir, create) {
  const parts = normalizeRelPath(relDir).split('/').filter(Boolean);
  let cur = g_saveDir;
  for (const part of parts) {
    cur = await cur.getDirectoryHandle(part, { create });
  }
  return cur;
}

async function getSaveHandle(relPath, create) {
  const norm = normalizeRelPath(relPath);
  if (!norm) throw Object.assign(new Error('empty path'), { name: 'NotFoundError' });
  const key = norm.toLowerCase();
  const cached = g_saveHandles.get(key);
  if (cached) {
    cached.lastUsed = ++g_lruTick;
    return cached.handle;
  }

  const parts = norm.split('/');
  const fileName = parts.pop();
  const dir = await resolveDir(parts.join('/'), create);
  const fh = await dir.getFileHandle(fileName, { create });
  evictSaveHandleIfNeeded();
  const sh = await fh.createSyncAccessHandle();
  g_saveHandles.set(key, { handle: sh, path: norm, lastUsed: ++g_lruTick, dirty: false });
  return sh;
}

function markSaveDirty(relPath) {
  const key = normalizeRelPath(relPath).toLowerCase();
  const ent = g_saveHandles.get(key);
  if (ent) ent.dirty = true;
}

function flushSaveKey(relPath) {
  const key = normalizeRelPath(relPath).toLowerCase();
  const ent = g_saveHandles.get(key);
  if (ent && ent.dirty) {
    try {
      ent.handle.flush();
      ent.dirty = false;
      g_stats.saveFlushes++;
    } catch {}
  }
}

async function listSavesRecursive(dirHandle = g_saveDir, prefix = '', out = []) {
  if (!dirHandle) return out;
  for await (const [name, entry] of dirHandle.entries()) {
    const rel = prefix ? `${prefix}/${name}` : name;
    if (entry.kind === 'directory') {
      out.push({ path: rel, size: 0, is_dir: 1 });
      await listSavesRecursive(entry, rel, out);
    } else {
      const key = rel.toLowerCase();
      let size = 0;
      const openEnt = g_saveHandles.get(key);
      if (openEnt) {
        size = openEnt.handle.getSize();
      } else {
        try {
          const f = await entry.getFile();
          size = f.size;
        } catch {
          size = 0;
        }
      }
      out.push({ path: rel, size, is_dir: 0 });
    }
  }
  return out;
}

async function copyFileData(srcPath, dstPath) {
  const srcH = await getSaveHandle(srcPath, false);
  const sz = srcH.getSize();
  const buf = new Uint8Array(sz);
  if (sz > 0) srcH.read(buf, { at: 0 });
  const dstH = await getSaveHandle(dstPath, true);
  dstH.truncate(0);
  if (sz > 0) dstH.write(buf, { at: 0 });
  dstH.flush();
}

async function removeSaveEntry(relPath) {
  const norm = normalizeRelPath(relPath);
  if (!norm) throw Object.assign(new Error('empty path'), { name: 'NotFoundError' });
  closeSaveHandlesUnder(norm);
  const parts = norm.split('/');
  const name = parts.pop();
  const dir = await resolveDir(parts.join('/'), false);
  await dir.removeEntry(name, { recursive: true });
}

// ---- Pack block fetch & cache ----
async function ensureBlockSlot(packId, blockIdx) {
  const key = `${packId}:${blockIdx}`;
  const existing = g_slabMap.get(key);
  if (existing !== undefined) {
    g_stats.cacheHits++;
    return existing;
  }

  g_stats.cacheMisses++;
  if (g_inFlightBlocks.has(key)) {
    return g_inFlightBlocks.get(key);
  }

  const p = g_packs.get(packId);
  if (!p) throw new Error(`Unknown pack id ${packId}`);

  const blockSize = p.block_size;
  const start = blockIdx * blockSize;
  if (start >= p.size) throw new Error(`Block out of range: pack=${packId} idx=${blockIdx}`);
  const end = Math.min(start + blockSize - 1, p.size - 1);
  const expectedLen = end - start + 1;

  const task = (async () => {
    const resp = await fetch(p.url, {
      headers: { Range: `bytes=${start}-${end}` },
      cache: 'no-store',
    });
    if (resp.status !== 206 && resp.status !== 200) {
      throw new Error(`HTTP ${resp.status} fetching ${p.url} bytes=${start}-${end}`);
    }
    const raw = new Uint8Array(await resp.arrayBuffer());
    let payload;
    if (resp.status === 200 && raw.byteLength > expectedLen) {
      payload = raw.subarray(start, start + expectedLen);
    } else {
      payload = raw;
    }

    if (packId === 0) {
      g_stats.coreBytesFetched += payload.byteLength;
    } else {
      g_stats.scenariosBytesFetched += payload.byteLength;
    }

    const padded = new Uint8Array(blockSize);
    padded.set(payload.subarray(0, Math.min(payload.byteLength, blockSize)));

    const slot = g_nextSlot++;
    g_slabHandle.write(padded, { at: slot * blockSize });
    g_slabMap.set(key, slot);
    g_slabDirty = true;
    g_metaDirty = true;
    g_dirtySlabsSinceFlush++;
    scheduleCacheFlush();
    return slot;
  })();

  g_inFlightBlocks.set(key, task);
  try {
    return await task;
  } finally {
    g_inFlightBlocks.delete(key);
  }
}

function readDataString(len) {
  if (len <= 0) return '';
  return textDec.decode(g_memU8.slice(g_dataOff, g_dataOff + len));
}

function writeDataBytes(bytes) {
  const n = Math.min(bytes.byteLength, g_dataCap);
  g_memU8.set(bytes.subarray(0, n), g_dataOff);
  return n;
}

async function handleRpc(op, arg0, arg1, arg2, arg3, pathLen) {
  g_stats.rpcCount++;
  try {
    switch (op) {
      case OP_READ_BLOCK: {
        const packId = arg0;
        const blockIdx = arg1 >>> 0;
        const p = g_packs.get(packId);
        if (!p) return { status: -ENOENT, retLen: 0 };
        const blockSize = p.block_size;
        const reqLen = Math.min(arg3 > 0 ? arg3 : blockSize, g_dataCap, blockSize);
        const slot = await ensureBlockSlot(packId, blockIdx);
        if (g_blockScratch.byteLength < reqLen) {
          g_blockScratch = new Uint8Array(reqLen);
        }
        const tmp = g_blockScratch.subarray(0, reqLen);
        const n = g_slabHandle.read(tmp, { at: slot * blockSize });
        g_memU8.set(tmp.subarray(0, n), g_dataOff);
        return { status: 0, retLen: n };
      }
      case OP_READ_SAVE: {
        const rel = readDataString(pathLen).replace(/\0+$/, '');
        const offset = (arg1 >>> 0) + (arg2 >>> 0) * 4294967296;
        const len = Math.min(arg3 >>> 0, g_dataCap);
        const sh = await getSaveHandle(rel, false);
        const sz = sh.getSize();
        if (offset >= sz) return { status: 0, retLen: 0 };
        const toRead = Math.min(len, sz - offset);
        const tmp = new Uint8Array(toRead);
        const n = sh.read(tmp, { at: offset });
        g_memU8.set(tmp.subarray(0, n), g_dataOff);
        return { status: 0, retLen: n };
      }
      case OP_WRITE_SAVE: {
        const raw = g_memU8.slice(g_dataOff, g_dataOff + pathLen);
        const rel = textDec.decode(raw).replace(/\0+$/, '');
        const offset = (arg1 >>> 0) + (arg2 >>> 0) * 4294967296;
        const dataLen = Math.min(arg3 >>> 0, g_dataCap - pathLen);
        const payload = g_memU8.slice(g_dataOff + pathLen, g_dataOff + pathLen + dataLen);
        const sh = await getSaveHandle(rel, true);
        const n = sh.write(payload, { at: offset });
        markSaveDirty(rel);
        scheduleSaveFlush();
        return { status: 0, retLen: n };
      }
      case OP_TRUNC_SAVE: {
        const rel = readDataString(pathLen).replace(/\0+$/, '');
        const newSize = (arg1 >>> 0) + (arg2 >>> 0) * 4294967296;
        const sh = await getSaveHandle(rel, true);
        sh.truncate(newSize);
        markSaveDirty(rel);
        scheduleSaveFlush();
        return { status: 0, retLen: 0 };
      }
      case OP_UNLINK_SAVE: {
        const rel = readDataString(pathLen).replace(/\0+$/, '');
        await removeSaveEntry(rel);
        return { status: 0, retLen: 0 };
      }
      case OP_RENAME_SAVE: {
        const raw = readDataString(pathLen);
        const sep = raw.indexOf('\0');
        if (sep < 0) return { status: -EINVAL, retLen: 0 };
        const oldRel = normalizeRelPath(raw.slice(0, sep));
        const newRel = normalizeRelPath(raw.slice(sep + 1));
        if (!oldRel || !newRel) return { status: -EINVAL, retLen: 0 };
        if (oldRel.toLowerCase() === newRel.toLowerCase()) return { status: 0, retLen: 0 };
        await copyFileData(oldRel, newRel);
        await removeSaveEntry(oldRel);
        return { status: 0, retLen: 0 };
      }
      case OP_MKDIR_SAVE: {
        const rel = readDataString(pathLen).replace(/\0+$/, '');
        await resolveDir(rel, true);
        return { status: 0, retLen: 0 };
      }
      case OP_LIST_SAVES: {
        const saves = await listSavesRecursive();
        const bytes = textEnc.encode(JSON.stringify(saves));
        const n = writeDataBytes(bytes);
        return { status: 0, retLen: n };
      }
      case OP_SYNC_META: {
        flushAllNow();
        return { status: 0, retLen: 0 };
      }
      case OP_FLUSH_SAVE: {
        const rel = readDataString(pathLen).replace(/\0+$/, '');
        flushSaveKey(rel);
        return { status: 0, retLen: 0 };
      }
      default:
        return { status: -EINVAL, retLen: 0 };
    }
  } catch (err) {
    return { status: errnoFromError(err), retLen: 0 };
  }
}

async function rpcLoop(gen) {
  let seenReq = Atomics.load(g_hdrI32, HDR_RESP_SEQ);
  while (gen === g_rpcGeneration && g_hdrI32) {
    const curReq = Atomics.load(g_hdrI32, HDR_REQ_SEQ);
    if (curReq === seenReq) {
      const waitRes = Atomics.waitAsync(g_hdrI32, HDR_REQ_SEQ, seenReq);
      if (waitRes.async) {
        await waitRes.value;
      }
      if (gen !== g_rpcGeneration || !g_hdrI32) break;
      continue;
    }

    seenReq = curReq;
    const op = Atomics.load(g_hdrI32, HDR_OP);
    const arg0 = Atomics.load(g_hdrI32, HDR_ARG0);
    const arg1 = Atomics.load(g_hdrI32, HDR_ARG1);
    const arg2 = Atomics.load(g_hdrI32, HDR_ARG2);
    const arg3 = Atomics.load(g_hdrI32, HDR_ARG3);
    const pathLen = Atomics.load(g_hdrI32, HDR_PATH_LEN);

    const res = await handleRpc(op, arg0, arg1, arg2, arg3, pathLen);
    if (gen !== g_rpcGeneration || !g_hdrI32) break;

    Atomics.store(g_hdrI32, HDR_STATUS, res.status | 0);
    Atomics.store(g_hdrI32, HDR_RET_LEN, res.retLen | 0);
    Atomics.store(g_hdrI32, HDR_RESP_SEQ, curReq);
    Atomics.notify(g_hdrI32, HDR_RESP_SEQ, 1);
  }
}

function attachRpc({ sab, hdrOff, dataOff, dataCap }) {
  const prevHdr = g_hdrI32;
  g_sab = sab;
  g_hdrOff = hdrOff >>> 0;
  g_dataOff = dataOff >>> 0;
  g_dataCap = dataCap >>> 0;
  g_hdrI32 = new Int32Array(g_sab, g_hdrOff, 16);
  g_memU8 = new Uint8Array(g_sab);
  const gen = ++g_rpcGeneration;
  if (prevHdr) {
    try { Atomics.notify(prevHdr, HDR_REQ_SEQ); } catch {}
  }
  g_rpcLoopActive = true;
  rpcLoop(gen).finally(() => {
    if (gen === g_rpcGeneration) g_rpcLoopActive = false;
  });
}

self.onmessage = async (ev) => {
  const msg = ev.data;
  if (!msg || !msg.type) return;

  try {
    switch (msg.type) {
      case 'INIT':
        await initWorker(msg.manifest);
        break;
      case 'ATTACH_RPC':
        attachRpc(msg);
        break;
      case 'LIST_SAVES': {
        const saves = g_opfsReady ? await listSavesRecursive() : [];
        self.postMessage({ type: 'SAVES_LIST', saves, savesJson: JSON.stringify(saves), stats: { ...g_stats } });
        break;
      }
      case 'EXPORT_SAVE': {
        const rel = normalizeRelPath(msg.relPath);
        const sh = await getSaveHandle(rel, false);
        const sz = sh.getSize();
        const buf = new Uint8Array(sz);
        if (sz > 0) sh.read(buf, { at: 0 });
        self.postMessage(
          { type: 'EXPORT_SAVE_DONE', relPath: rel, data: buf.buffer, size: sz, stats: { ...g_stats } },
          [buf.buffer]
        );
        break;
      }
      case 'IMPORT_SAVE': {
        const rel = normalizeRelPath(msg.relPath);
        const data = msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
        const sh = await getSaveHandle(rel, true);
        sh.truncate(0);
        if (data.byteLength > 0) sh.write(data, { at: 0 });
        sh.flush();
        self.postMessage({ type: 'IMPORT_SAVE_DONE', relPath: rel, size: data.byteLength, stats: { ...g_stats } });
        break;
      }
      case 'DELETE_SAVE': {
        const rel = normalizeRelPath(msg.relPath);
        await removeSaveEntry(rel);
        self.postMessage({ type: 'DELETE_SAVE_DONE', relPath: rel, stats: { ...g_stats } });
        break;
      }
      case 'GET_STATS':
        updateDiskStats();
        self.postMessage({ type: 'STATS', stats: { ...g_stats } });
        break;
      case 'FLUSH_ALL':
        flushAllNow();
        updateDiskStats();
        self.postMessage({ type: 'FLUSH_ALL_DONE', stats: { ...g_stats } });
        break;
      default:
        break;
    }
  } catch (err) {
    self.postMessage({
      type: 'ERROR',
      requestType: msg.type,
      message: err && err.message ? String(err.message) : String(err),
    });
  }
};
