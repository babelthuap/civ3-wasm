/*
 * media_bridge.js - Out-of-heap HTML5 <video> and <audio> bridge for Civ3 Wasm.
 *
 * Exposes window.Civ3Media = { install(Module, opts), setMuted(muted), getStatus() }
 * Implements:
 *   Module.civ3VideoOpen(id, urlPtr, stPtr, w, h, fps, frames)
 *   Module.civ3VideoCtl(id, cmd, val)   // cmd: 1=pause, 2=vol(0..1000), 3=seek_frame, 4=close
 *     stPtr uint32_t[4]: { state, frame, paused, blocked }
 *     state: 0=init, 1=playing, 2=ended, 3=skipped, 4=error
 *   Module.civ3MusicOpen(id, urlOrPtr, stPtr)
 *   Module.civ3MusicCtl(id, cmd, val)   // cmd: 1=play(loop), 2=stop, 3=pause, 4=vol(0..1000), 5=seek_ms, 6=close
 *     stPtr uint32_t[4]: { state, pos_ms, dur_ms, blocked }
 *     state: 0=init, 1=playing, 2=ended, 3=paused, 4=error
 *
 * Never caches TypedArrays across memory.grow: always reads Module.HEAPU32 dynamically.
 */
(function (global) {
  'use strict';

  var VIDEO_STATE_INIT = 0;
  var VIDEO_STATE_PLAYING = 1;
  var VIDEO_STATE_ENDED = 2;
  var VIDEO_STATE_SKIPPED = 3;
  var VIDEO_STATE_ERROR = 4;

  var MUSIC_STATE_INIT = 0;
  var MUSIC_STATE_PLAYING = 1;
  var MUSIC_STATE_ENDED = 2;
  var MUSIC_STATE_PAUSED = 3;
  var MUSIC_STATE_ERROR = 4;

  var mod = null;
  var opts = {};
  var mutedOverride = null;
  var activeVideo = null;
  var overlayEl = null;
  var musicPool = new Map();
  var gestureBound = false;

  function clamp(v, lo, hi) {
    return v < lo ? lo : v > hi ? hi : v;
  }

  function isMutedNow() {
    if (typeof mutedOverride === 'boolean') return mutedOverride;
    if (opts && typeof opts.isMuted === 'function') {
      try {
        return !!opts.isMuted();
      } catch (_e) {}
    }
    return false;
  }

  function isAutostart() {
    try {
      var sp = new URLSearchParams(global.location.search || '');
      return sp.get('autostart') === '1';
    } catch (_e) {
      return false;
    }
  }

  function getHeapU32() {
    if (mod && mod.HEAPU32 && mod.HEAPU32.buffer && mod.HEAPU32.buffer.byteLength > 0) {
      return mod.HEAPU32;
    }
    if (typeof global.wasmMemory !== 'undefined' && global.wasmMemory && global.wasmMemory.buffer) {
      return new Uint32Array(global.wasmMemory.buffer);
    }
    return null;
  }

  function writeSt(stPtr, index, value) {
    var h = getHeapU32();
    if (!h || !stPtr) return;
    var i = (stPtr >>> 2) + index;
    if (i < 0 || i >= h.length) return;
    var u = value >>> 0;
    if (
      typeof SharedArrayBuffer !== 'undefined' &&
      h.buffer instanceof SharedArrayBuffer &&
      typeof Atomics !== 'undefined'
    ) {
      Atomics.store(h, i, u);
    } else {
      h[i] = u;
    }
  }

  function readStr(urlOrPtr) {
    if (typeof urlOrPtr === 'string') return urlOrPtr;
    if (!urlOrPtr) return '';
    if (mod && typeof mod.UTF8ToString === 'function') {
      return mod.UTF8ToString(urlOrPtr);
    }
    var h = getHeapU32();
    if (!h) return '';
    var u8 = new Uint8Array(h.buffer);
    var end = urlOrPtr >>> 0;
    while (end < u8.length && u8[end] !== 0) end++;
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8').decode(u8.subarray(urlOrPtr >>> 0, end));
    }
    var s = '';
    for (var i = urlOrPtr >>> 0; i < end; i++) s += String.fromCharCode(u8[i]);
    return s;
  }

  function ensureOverlay() {
    if (overlayEl && overlayEl.isConnected) return overlayEl;
    var existing = document.getElementById('video-overlay');
    if (existing) {
      overlayEl = existing;
    } else {
      overlayEl = document.createElement('div');
      overlayEl.id = 'video-overlay';
      var parent = (opts && opts.container) || document.body;
      parent.appendChild(overlayEl);
    }
    overlayEl.style.position = 'fixed';
    overlayEl.style.pointerEvents = 'none';
    overlayEl.style.display = 'none';
    overlayEl.style.background = '#000';
    overlayEl.style.zIndex = '40';
    overlayEl.style.overflow = 'hidden';
    overlayEl.style.alignItems = 'center';
    overlayEl.style.justifyContent = 'center';
    return overlayEl;
  }

  function getTargetRect() {
    if (opts && typeof opts.getLetterboxRect === 'function') {
      try {
        var r = opts.getLetterboxRect();
        if (r && r.width > 0 && r.height > 0) {
          return {
            left: typeof r.left === 'number' ? r.left : (r.x || 0),
            top: typeof r.top === 'number' ? r.top : (r.y || 0),
            width: r.width,
            height: r.height,
          };
        }
      } catch (_e) {}
    }
    if (opts && opts.container && typeof opts.container.getBoundingClientRect === 'function') {
      var cr = opts.container.getBoundingClientRect();
      if (cr.width > 0 && cr.height > 0) {
        return { left: cr.left, top: cr.top, width: cr.width, height: cr.height };
      }
    }
    return { left: 0, top: 0, width: global.innerWidth || 1024, height: global.innerHeight || 768 };
  }

  function alignOverlay() {
    if (!overlayEl || !activeVideo) return;
    var r = getTargetRect();
    overlayEl.style.left = Math.round(r.left) + 'px';
    overlayEl.style.top = Math.round(r.top) + 'px';
    overlayEl.style.width = Math.round(r.width) + 'px';
    overlayEl.style.height = Math.round(r.height) + 'px';
  }

  function resumeBlockedMedia() {
    if (mod && mod.hleAudio && mod.hleAudio.state !== 'running') {
      try {
        mod.hleAudio.resume().catch(function () {});
      } catch (_e) {}
    }
    musicPool.forEach(function (entry) {
      if (entry.closed || !entry.wantPlay || !entry.blocked) return;
      entry.audio.muted = isMutedNow();
      entry.audio.volume = entry.vol;
      entry.audio.play().then(function () {
        if (entry.closed) return;
        entry.blocked = 0;
        writeSt(entry.stPtr, 3, 0);
        entry.state = MUSIC_STATE_PLAYING;
        writeSt(entry.stPtr, 0, MUSIC_STATE_PLAYING);
      }).catch(function () {});
    });
  }

  function ensureGestureListeners() {
    if (gestureBound) return;
    gestureBound = true;
    global.addEventListener('pointerdown', resumeBlockedMedia, { passive: true, capture: true });
    global.addEventListener('keydown', resumeBlockedMedia, { passive: true, capture: true });
  }

  function closeActiveVideo(finalState) {
    var v = activeVideo;
    if (!v) return;
    activeVideo = null;
    v.closed = true;

    if (typeof finalState === 'number') {
      v.state = finalState;
      writeSt(v.stPtr, 0, finalState);
    }
    writeSt(v.stPtr, 3, 0);

    if (v.rafId) {
      cancelAnimationFrame(v.rafId);
      v.rafId = 0;
    }
    if (v.onKeyDown) {
      global.removeEventListener('keydown', v.onKeyDown, true);
      v.onKeyDown = null;
    }
    if (v.onResize) {
      global.removeEventListener('resize', v.onResize);
      v.onResize = null;
    }
    if (v.video) {
      try {
        v.video.pause();
        v.video.removeAttribute('src');
        v.video.load();
      } catch (_e) {}
    }
    if (overlayEl) {
      overlayEl.style.display = 'none';
      overlayEl.style.pointerEvents = 'none';
      overlayEl.textContent = '';
    }
  }

  function buildPromptUI(v) {
    var box = document.createElement('div');
    box.className = 'civ3-video-prompt';
    box.style.position = 'absolute';
    box.style.inset = '0';
    box.style.display = 'none';
    box.style.flexDirection = 'column';
    box.style.alignItems = 'center';
    box.style.justifyContent = 'center';
    box.style.gap = '12px';
    box.style.background = 'rgba(0,0,0,0.65)';
    box.style.zIndex = '2';

    var row = document.createElement('div');
    row.style.display = 'flex';
    row.style.gap = '12px';
    row.style.flexWrap = 'wrap';
    row.style.justifyContent = 'center';

    function makeBtn(label, bg) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.style.padding = '10px 18px';
      b.style.fontSize = '15px';
      b.style.fontWeight = '600';
      b.style.color = '#fff';
      b.style.background = bg;
      b.style.border = '1px solid rgba(255,255,255,0.28)';
      b.style.borderRadius = '6px';
      b.style.cursor = 'pointer';
      return b;
    }

    var playBtn = makeBtn('\u25B6 Play Intro', '#b47a2a');
    var skipBtn = makeBtn('Skip (Esc)', '#333');

    playBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (v.closed) return;
      v.blocked = 0;
      writeSt(v.stPtr, 3, 0);
      box.style.display = 'none';
      v.video.muted = isMutedNow();
      v.video.volume = v.vol;
      v.video.play().then(function () {
        if (v.closed) return;
        v.state = VIDEO_STATE_PLAYING;
        writeSt(v.stPtr, 0, VIDEO_STATE_PLAYING);
      }).catch(function () {
        if (v.closed) return;
        v.video.muted = true;
        v.video.play().catch(function () {
          if (!v.closed) closeActiveVideo(VIDEO_STATE_ERROR);
        });
      });
    });

    skipBtn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (!v.closed) closeActiveVideo(VIDEO_STATE_SKIPPED);
    });

    row.appendChild(playBtn);
    row.appendChild(skipBtn);
    box.appendChild(row);
    return box;
  }

  function updateVideoFrame(v) {
    if (v.closed || !v.video || !v.fps) return;
    var ct = v.video.currentTime;
    if (!Number.isFinite(ct) || ct < 0) ct = 0;
    var fr = Math.floor(ct * v.fps) + 1;
    if (v.frames > 0 && fr > v.frames) fr = v.frames;
    if (fr < 1) fr = 1;
    if (fr !== v.frame) {
      v.frame = fr;
      writeSt(v.stPtr, 1, fr);
    }
  }

  function civ3VideoOpen(id, urlPtr, stPtr, w, h, fps, frames) {
    closeActiveVideo(null);
    var src = readStr(urlPtr);
    var overlay = ensureOverlay();
    overlay.textContent = '';

    var video = document.createElement('video');
    video.playsInline = true;
    video.setAttribute('playsinline', '');
    video.preload = 'auto';
    video.style.width = '100%';
    video.style.height = '100%';
    video.style.objectFit = 'contain';
    video.style.display = 'block';
    video.style.background = '#000';
    video.muted = isMutedNow();
    video.volume = 1.0;

    var v = {
      id: id,
      src: src,
      stPtr: stPtr >>> 0,
      width: w | 0,
      height: h | 0,
      fps: Number(fps) > 0 ? Number(fps) : 15,
      frames: frames | 0,
      vol: 1.0,
      state: VIDEO_STATE_INIT,
      frame: 0,
      paused: 0,
      blocked: 0,
      closed: false,
      video: video,
      prompt: null,
      rafId: 0,
      onKeyDown: null,
      onResize: null,
    };
    activeVideo = v;

    writeSt(v.stPtr, 0, VIDEO_STATE_INIT);
    writeSt(v.stPtr, 1, 0);
    writeSt(v.stPtr, 2, 0);
    writeSt(v.stPtr, 3, 0);

    var prompt = buildPromptUI(v);
    v.prompt = prompt;

    overlay.appendChild(video);
    overlay.appendChild(prompt);
    overlay.style.display = 'flex';
    overlay.style.pointerEvents = 'auto';
    alignOverlay();

    video.addEventListener('click', function () {
      if (!v.closed && !v.blocked) closeActiveVideo(VIDEO_STATE_SKIPPED);
    });

    v.onKeyDown = function (ev) {
      if (v.closed) return;
      if (ev.key === 'Escape' || ev.key === ' ' || ev.key === 'Enter' || ev.code === 'Space') {
        ev.preventDefault();
        ev.stopPropagation();
        closeActiveVideo(VIDEO_STATE_SKIPPED);
      }
    };
    global.addEventListener('keydown', v.onKeyDown, true);

    v.onResize = function () {
      alignOverlay();
    };
    global.addEventListener('resize', v.onResize);

    video.addEventListener('playing', function () {
      if (v.closed) return;
      v.state = VIDEO_STATE_PLAYING;
      v.paused = 0;
      v.blocked = 0;
      prompt.style.display = 'none';
      writeSt(v.stPtr, 0, VIDEO_STATE_PLAYING);
      writeSt(v.stPtr, 2, 0);
      writeSt(v.stPtr, 3, 0);
      updateVideoFrame(v);
    });

    video.addEventListener('pause', function () {
      if (v.closed || video.ended) return;
      v.paused = 1;
      writeSt(v.stPtr, 2, 1);
    });

    video.addEventListener('timeupdate', function () {
      updateVideoFrame(v);
    });

    video.addEventListener('ended', function () {
      if (v.closed) return;
      if (v.frames > 0) {
        v.frame = v.frames;
        writeSt(v.stPtr, 1, v.frames);
      }
      closeActiveVideo(VIDEO_STATE_ENDED);
    });

    video.addEventListener('error', function () {
      if (v.closed) return;
      console.warn('[media_bridge] video error:', src, video.error);
      closeActiveVideo(VIDEO_STATE_ERROR);
    });

    function tick() {
      if (v.closed) return;
      alignOverlay();
      if (!video.paused && !video.ended) updateVideoFrame(v);
      v.rafId = requestAnimationFrame(tick);
    }
    v.rafId = requestAnimationFrame(tick);

    video.src = src;
    var playPromise = null;
    try {
      playPromise = video.play();
    } catch (e) {
      playPromise = Promise.reject(e);
    }
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(function (err) {
        if (v.closed) return;
        if (err && err.name === 'NotAllowedError') {
          if (isAutostart() || isMutedNow()) {
            video.muted = true;
            video.play().then(function () {
              if (v.closed) return;
              v.blocked = 0;
              writeSt(v.stPtr, 3, 0);
              v.state = VIDEO_STATE_PLAYING;
              writeSt(v.stPtr, 0, VIDEO_STATE_PLAYING);
            }).catch(function () {
              if (v.closed) return;
              v.blocked = 1;
              writeSt(v.stPtr, 3, 1);
              prompt.style.display = 'flex';
            });
          } else {
            v.blocked = 1;
            writeSt(v.stPtr, 3, 1);
            prompt.style.display = 'flex';
          }
        } else {
          console.warn('[media_bridge] video play failed:', src, err);
          closeActiveVideo(VIDEO_STATE_ERROR);
        }
      });
    }
  }

  function civ3VideoCtl(id, cmd, val) {
    if (!activeVideo || activeVideo.id !== id || activeVideo.closed) return;
    var v = activeVideo;
    switch (cmd | 0) {
      case 1: // pause(val)
        if (val) {
          v.paused = 1;
          writeSt(v.stPtr, 2, 1);
          try {
            v.video.pause();
          } catch (_e) {}
        } else {
          v.paused = 0;
          writeSt(v.stPtr, 2, 0);
          v.video.play().catch(function () {});
        }
        break;
      case 2: // vol(0..1000)
        v.vol = clamp((val | 0) / 1000, 0, 1);
        v.video.volume = v.vol;
        v.video.muted = isMutedNow();
        break;
      case 3: // seek_frame(val)
        if (v.fps > 0) {
          var targetSec = Math.max(0, ((val | 0) - 1) / v.fps);
          try {
            v.video.currentTime = targetSec;
          } catch (_e) {}
          v.frame = Math.max(1, val | 0);
          writeSt(v.stPtr, 1, v.frame);
          if (v.state === VIDEO_STATE_ENDED) {
            v.state = VIDEO_STATE_PLAYING;
            writeSt(v.stPtr, 0, VIDEO_STATE_PLAYING);
          }
        }
        break;
      case 4: // close
        closeActiveVideo(null);
        break;
      default:
        break;
    }
  }

  function syncMusicDur(entry) {
    var d = entry.audio.duration;
    if (Number.isFinite(d) && d > 0) {
      var ms = Math.round(d * 1000);
      if (ms !== entry.durMs) {
        entry.durMs = ms;
        writeSt(entry.stPtr, 2, ms);
      }
    }
  }

  function syncMusicPos(entry) {
    var ct = entry.audio.currentTime;
    if (Number.isFinite(ct) && ct >= 0) {
      var ms = Math.round(ct * 1000);
      if (ms !== entry.posMs) {
        entry.posMs = ms;
        writeSt(entry.stPtr, 1, ms);
      }
    }
  }

  function civ3MusicOpen(id, urlOrPtr, stPtr) {
    var old = musicPool.get(id);
    if (old) civ3MusicCtl(id, 6, 0);

    var src = readStr(urlOrPtr);
    var audio = document.createElement('audio');
    audio.preload = 'auto';
    audio.muted = isMutedNow();
    audio.volume = 1.0;

    var entry = {
      id: id,
      src: src,
      stPtr: stPtr >>> 0,
      audio: audio,
      vol: 1.0,
      state: MUSIC_STATE_INIT,
      posMs: 0,
      durMs: 0,
      blocked: 0,
      wantPlay: false,
      pendingSeekMs: -1,
      closed: false,
    };
    musicPool.set(id, entry);

    writeSt(entry.stPtr, 0, MUSIC_STATE_INIT);
    writeSt(entry.stPtr, 1, 0);
    writeSt(entry.stPtr, 2, 0);
    writeSt(entry.stPtr, 3, 0);

    audio.addEventListener('loadedmetadata', function () {
      if (entry.closed) return;
      syncMusicDur(entry);
      if (entry.pendingSeekMs >= 0) {
        try {
          audio.currentTime = entry.pendingSeekMs / 1000;
        } catch (_e) {}
        entry.pendingSeekMs = -1;
      }
    });

    audio.addEventListener('durationchange', function () {
      if (!entry.closed) syncMusicDur(entry);
    });

    audio.addEventListener('timeupdate', function () {
      if (!entry.closed) syncMusicPos(entry);
    });

    audio.addEventListener('play', function () {
      if (entry.closed) return;
      entry.blocked = 0;
      entry.state = MUSIC_STATE_PLAYING;
      writeSt(entry.stPtr, 0, MUSIC_STATE_PLAYING);
      writeSt(entry.stPtr, 3, 0);
    });

    audio.addEventListener('playing', function () {
      if (entry.closed) return;
      entry.blocked = 0;
      entry.state = MUSIC_STATE_PLAYING;
      writeSt(entry.stPtr, 0, MUSIC_STATE_PLAYING);
      writeSt(entry.stPtr, 3, 0);
      syncMusicDur(entry);
      syncMusicPos(entry);
    });

    audio.addEventListener('pause', function () {
      if (entry.closed || audio.ended) return;
      if (entry.state === MUSIC_STATE_PLAYING) {
        entry.state = MUSIC_STATE_PAUSED;
        writeSt(entry.stPtr, 0, MUSIC_STATE_PAUSED);
      }
      syncMusicPos(entry);
    });

    audio.addEventListener('ended', function () {
      if (entry.closed) return;
      syncMusicDur(entry);
      syncMusicPos(entry);
      entry.wantPlay = false;
      entry.state = MUSIC_STATE_ENDED;
      writeSt(entry.stPtr, 0, MUSIC_STATE_ENDED);
    });

    audio.addEventListener('error', function () {
      if (entry.closed) return;
      console.warn('[media_bridge] music error:', src, audio.error);
      entry.wantPlay = false;
      entry.state = MUSIC_STATE_ERROR;
      writeSt(entry.stPtr, 0, MUSIC_STATE_ERROR);
    });

    audio.src = src;
  }

  function civ3MusicCtl(id, cmd, val) {
    var entry = musicPool.get(id);
    if (!entry || entry.closed) return;
    var a = entry.audio;
    switch (cmd | 0) {
      case 1: // play(loop)
        entry.wantPlay = true;
        a.loop = !!(val | 0);
        a.muted = isMutedNow();
        a.volume = entry.vol;
        a.play().then(function () {
          if (entry.closed) return;
          entry.blocked = 0;
          entry.state = MUSIC_STATE_PLAYING;
          writeSt(entry.stPtr, 0, MUSIC_STATE_PLAYING);
          writeSt(entry.stPtr, 3, 0);
        }).catch(function (err) {
          if (entry.closed) return;
          if (err && err.name === 'NotAllowedError') {
            entry.blocked = 1;
            writeSt(entry.stPtr, 3, 1);
          } else {
            console.warn('[media_bridge] music play failed:', entry.src, err);
            entry.wantPlay = false;
            entry.state = MUSIC_STATE_ERROR;
            writeSt(entry.stPtr, 0, MUSIC_STATE_ERROR);
          }
        });
        break;
      case 2: // stop
        entry.wantPlay = false;
        entry.blocked = 0;
        try {
          a.pause();
          a.currentTime = 0;
        } catch (_e) {}
        entry.posMs = 0;
        entry.state = MUSIC_STATE_PAUSED;
        writeSt(entry.stPtr, 0, MUSIC_STATE_PAUSED);
        writeSt(entry.stPtr, 1, 0);
        writeSt(entry.stPtr, 3, 0);
        break;
      case 3: // pause
        entry.wantPlay = false;
        try {
          a.pause();
        } catch (_e) {}
        entry.state = MUSIC_STATE_PAUSED;
        writeSt(entry.stPtr, 0, MUSIC_STATE_PAUSED);
        syncMusicPos(entry);
        break;
      case 4: // vol(0..1000)
        entry.vol = clamp((val | 0) / 1000, 0, 1);
        a.volume = entry.vol;
        a.muted = isMutedNow();
        break;
      case 5: // seek_ms
        if ((val | 0) >= 0) {
          if (a.readyState >= 1) {
            try {
              a.currentTime = (val | 0) / 1000;
            } catch (_e) {}
            entry.posMs = val | 0;
            writeSt(entry.stPtr, 1, entry.posMs);
          } else {
            entry.pendingSeekMs = val | 0;
          }
        }
        break;
      case 6: // close
        entry.closed = true;
        entry.wantPlay = false;
        musicPool.delete(id);
        try {
          a.pause();
          a.removeAttribute('src');
          a.load();
        } catch (_e) {}
        break;
      default:
        break;
    }
  }

  function setMuted(muted) {
    mutedOverride = !!muted;
    var m = isMutedNow();
    if (activeVideo && activeVideo.video && !activeVideo.closed) {
      activeVideo.video.muted = m;
    }
    musicPool.forEach(function (entry) {
      if (!entry.closed) entry.audio.muted = m;
    });
  }

  function getStatus() {
    var music = [];
    musicPool.forEach(function (e) {
      if (e.closed) return;
      var d = e.audio.duration;
      music.push({
        id: e.id,
        src: e.src,
        currentTime: e.audio.currentTime,
        duration: Number.isFinite(d) ? d : 0,
        paused: e.audio.paused,
        ended: e.audio.ended,
        loop: e.audio.loop,
        volume: e.audio.volume,
        muted: e.audio.muted,
        state: e.state,
        blocked: e.blocked,
        readyState: e.audio.readyState,
      });
    });
    return {
      muted: isMutedNow(),
      video: activeVideo
        ? {
            id: activeVideo.id,
            src: activeVideo.src,
            width: activeVideo.width,
            height: activeVideo.height,
            fps: activeVideo.fps,
            frames: activeVideo.frames,
            currentTime: activeVideo.video.currentTime,
            duration: Number.isFinite(activeVideo.video.duration) ? activeVideo.video.duration : 0,
            paused: activeVideo.video.paused,
            ended: activeVideo.video.ended,
            blocked: activeVideo.blocked,
            state: activeVideo.state,
            frame: activeVideo.frame,
          }
        : null,
      music: music,
      audioContextState: mod && mod.hleAudio ? mod.hleAudio.state : null,
    };
  }

  function install(Module, options) {
    mod = Module;
    opts = options || {};
    ensureGestureListeners();
    Module.civ3VideoOpen = civ3VideoOpen;
    Module.civ3VideoCtl = civ3VideoCtl;
    Module.civ3MusicOpen = civ3MusicOpen;
    Module.civ3MusicCtl = civ3MusicCtl;
  }

  global.Civ3Media = {
    install: install,
    setMuted: setMuted,
    getStatus: getStatus,
  };
})(window);
