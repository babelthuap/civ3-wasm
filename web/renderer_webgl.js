/*
 * renderer_webgl.js - HiDPI WebGL2/WebGL1 presenter for Civilization III: Conquests.
 *
 * Supports:
 *   - 32 bpp BGRX/XRGB (little-endian [B, G, R, X] -> RGBA upload + shader swizzle)
 *   - 16 bpp RGB565    (UNSIGNED_SHORT_5_6_5 direct upload)
 *
 * Scaling modes:
 *   0 = sharp   (single-pass sharp-bilinear)
 *   1 = smooth  (standard bilinear)
 *   2 = crt     (sharp-bilinear + subtle horizontal scanlines)
 *   3 = nearest (nearest-neighbor)
 *   4 = integer (whole-number integer scale + nearest-neighbor)
 *
 * Coalesces frame uploads and draws via requestAnimationFrame and copies each
 * incoming framebuffer into a reusable staging buffer so Wasm memory.grow or
 * burst presents never tear or read detached buffers.
 */

export const SCALING_MODES = ['sharp', 'smooth', 'crt', 'nearest', 'integer'];

const VERT_SRC = `
attribute vec2 aPos;
attribute vec2 aUv;
varying vec2 vUv;
void main() {
    vUv = aUv;
    gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAG_SRC = `
precision mediump float;
varying vec2 vUv;
uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform vec2 uDstSize;
uniform int uIsBGRX;
uniform int uMode;

vec2 sharpUv(vec2 uv, vec2 texSize, vec2 dstSize) {
    vec2 t = uv * texSize;
    vec2 texel = floor(t - 0.5) + 0.5;
    vec2 f = t - texel;
    vec2 scale = max(dstSize / max(texSize, vec2(1.0)), vec2(1.0));
    vec2 w = 0.5 / scale;
    vec2 blended = clamp((f - (0.5 - w)) / (2.0 * w), 0.0, 1.0);
    return (texel + blended) / texSize;
}

void main() {
    vec2 uv = vUv;
    if (uMode == 0 || uMode == 2) {
        uv = sharpUv(vUv, uTexSize, uDstSize);
    } else if (uMode == 3 || uMode == 4) {
        vec2 t = floor(vUv * uTexSize) + 0.5;
        uv = t / uTexSize;
    }

    vec4 c = texture2D(uTex, uv);
    vec3 rgb = (uIsBGRX == 1) ? vec3(c.b, c.g, c.r) : c.rgb;

    if (uMode == 2 && uDstSize.y >= uTexSize.y * 1.8) {
        float row = fract(vUv.y * uTexSize.y);
        if (row > 0.6667) {
            rgb *= 0.625;
        }
    }

    gl_FragColor = vec4(rgb, 1.0);
}
`;

function isPow2(n) {
    return n > 0 && (n & (n - 1)) === 0;
}

function compileShader(gl, type, source) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, source);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        const log = gl.getShaderInfoLog(sh) || 'unknown shader error';
        gl.deleteShader(sh);
        throw new Error('WebGL shader compile failed: ' + log);
    }
    return sh;
}

function createProgram(gl, vsSrc, fsSrc) {
    const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        const log = gl.getProgramInfoLog(prog) || 'unknown link error';
        gl.deleteProgram(prog);
        throw new Error('WebGL program link failed: ' + log);
    }
    return prog;
}

function normalizeMode(mode) {
    if (typeof mode === 'number' && mode >= 0 && mode < SCALING_MODES.length) {
        return mode | 0;
    }
    if (typeof mode === 'string') {
        const idx = SCALING_MODES.indexOf(mode.toLowerCase());
        if (idx >= 0) return idx;
    }
    return -1;
}

export function createWebGLRenderer(canvas, options = {}) {
    if (!canvas) throw new Error('createWebGLRenderer: canvas is required');

    const ctxAttrs = {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        desynchronized: true,
        preserveDrawingBuffer: true, // ensures screenshots/readPixels stay accurate
        powerPreference: 'high-performance',
    };

    let gl = canvas.getContext('webgl2', ctxAttrs);
    let isWebGL2 = !!gl;
    if (!gl) {
        gl = canvas.getContext('webgl', ctxAttrs) || canvas.getContext('experimental-webgl', ctxAttrs);
    }
    if (!gl) {
        throw new Error('WebGL is not available in this browser');
    }

    const onLetterboxChange = typeof options.onLetterboxChange === 'function' ? options.onLetterboxChange : null;

    let program = null;
    let vbo = null;
    let tex = null;
    let locs = null;
    let contextLost = false;
    let disposed = false;

    let texW = 0;
    let texH = 0;
    let texBpp = 0;
    let texFilterLinear = false;

    let srcW = 1024;
    let srcH = 768;
    let srcBpp = 32;
    let hasFrame = false;
    let dirtyTex = false;
    let dirtyX0 = 0;
    let dirtyY0 = 0;
    let dirtyX1 = 0;
    let dirtyY1 = 0;
    let hasDirtyRect = false;

    let stagingU8 = null;
    let stagingU16 = null;
    let stagingBytes = 0;

    let userMode = 0; // default: sharp
    let userModePinned = false;
    let effectiveMode = 0;

    let cssW = 0;
    let cssH = 0;
    let cachedRect = { left: 0, top: 0, width: 0, height: 0 };
    let backingW = 0;
    let backingH = 0;
    let dpr = Math.max(1, window.devicePixelRatio || 1);

    let lastSrcMap = { dx: 0, dy: 0, dw: 1024, dh: 768, cw: 1024, ch: 768 };
    let localRect = { x: 0, y: 0, w: 0, h: 0 };
    let vpRect = { x: 0, y: 0, w: 0, h: 0 };
    let lastNotifiedKey = '';

    let rafId = 0;
    let framesPresented = 0;
    let drawsCompleted = 0;
    let droppedCoalesced = 0;
    let pendingUploadCount = 0;
    let lastPresentTs = 0;
    const presentSamples = []; // { ts, gap, dirtyPx, fullPx }
    let fullRectStateKey = '';

    function initGL() {
        program = createProgram(gl, VERT_SRC, FRAG_SRC);
        locs = {
            aPos: gl.getAttribLocation(program, 'aPos'),
            aUv: gl.getAttribLocation(program, 'aUv'),
            uTex: gl.getUniformLocation(program, 'uTex'),
            uTexSize: gl.getUniformLocation(program, 'uTexSize'),
            uDstSize: gl.getUniformLocation(program, 'uDstSize'),
            uIsBGRX: gl.getUniformLocation(program, 'uIsBGRX'),
            uMode: gl.getUniformLocation(program, 'uMode'),
        };

        // Fullscreen triangle strip: (x, y, u, v), top-down image origin (v=0 at top)
        const verts = new Float32Array([
            -1, -1, 0, 1,
             1, -1, 1, 1,
            -1,  1, 0, 0,
             1,  1, 1, 0,
        ]);
        vbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

        tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

        texW = 0;
        texH = 0;
        texBpp = 0;
        if (hasFrame) dirtyTex = true;
    }

    function computeBackingDst(bw, bh, fw, fh, mode) {
        if (bw <= 0 || bh <= 0 || fw <= 0 || fh <= 0) {
            return { x: 0, y: 0, w: Math.max(0, bw), h: Math.max(0, bh) };
        }
        let dw, dh;
        if (mode === 4) {
            const k = Math.max(1, Math.min(Math.floor(bw / fw), Math.floor(bh / fh)));
            dw = fw * k;
            dh = fh * k;
        } else if (bw * fh > bh * fw) {
            dh = bh;
            dw = Math.round((bh * fw) / fh);
        } else {
            dw = bw;
            dh = Math.round((bw * fh) / fw);
        }
        if (dw < 1) dw = 1;
        if (dh < 1) dh = 1;
        const dx = Math.floor((bw - dw) / 2);
        const dy = Math.floor((bh - dh) / 2);
        return { x: dx, y: dy, w: dw, h: dh };
    }

    function syncBackingSize() {
        const rect = canvas.getBoundingClientRect();
        cachedRect = { left: rect.left, top: rect.top, width: rect.width, height: rect.height };
        cssW = rect.width;
        cssH = rect.height;
        dpr = Math.max(1, window.devicePixelRatio || 1);
        const wantW = Math.max(1, Math.round(cssW * dpr));
        const wantH = Math.max(1, Math.round(cssH * dpr));
        if (cssW > 0 && cssH > 0 && (canvas.width !== wantW || canvas.height !== wantH)) {
            canvas.width = wantW;
            canvas.height = wantH;
        }
        backingW = canvas.width || 1;
        backingH = canvas.height || 1;
        updateRects(cachedRect);
    }

    function updateRects(rectArg) {
        const rect = rectArg || cachedRect;
        cssW = rect.width;
        cssH = rect.height;
        const scaleX = backingW > 0 && cssW > 0 ? cssW / backingW : 1 / dpr;
        const scaleY = backingH > 0 && cssH > 0 ? cssH / backingH : 1 / dpr;
        const dst = computeBackingDst(backingW, backingH, srcW, srcH, effectiveMode);

        localRect = {
            x: dst.x * scaleX,
            y: dst.y * scaleY,
            w: dst.w * scaleX,
            h: dst.h * scaleY,
        };
        vpRect = {
            x: rect.left + localRect.x,
            y: rect.top + localRect.y,
            w: localRect.w,
            h: localRect.h,
        };

        if (onLetterboxChange) {
            const key = `${localRect.x.toFixed(1)},${localRect.y.toFixed(1)},${localRect.w.toFixed(1)},${localRect.h.toFixed(1)}|` +
                        `${vpRect.x.toFixed(1)},${vpRect.y.toFixed(1)}|` +
                        `${lastSrcMap.dx},${lastSrcMap.dy},${lastSrcMap.dw},${lastSrcMap.dh},${lastSrcMap.cw},${lastSrcMap.ch}`;
            if (key !== lastNotifiedKey) {
                lastNotifiedKey = key;
                try {
                    onLetterboxChange(getLetterboxRect(), { ...localRect }, { ...lastSrcMap });
                } catch (_e) {
                    // never break rendering from a layout observer error
                }
            }
        }
        return dst;
    }

    function ensureStaging(byteLen) {
        if (stagingBytes < byteLen || !stagingU8) {
            const aligned = (byteLen + 3) & ~3;
            const buf = new ArrayBuffer(aligned);
            stagingU8 = new Uint8Array(buf);
            stagingU16 = new Uint16Array(buf);
            stagingBytes = aligned;
        }
    }

    function scheduleDraw() {
        if (disposed || rafId) return;
        rafId = window.requestAnimationFrame(drawNow);
    }

    function drawNow() {
        rafId = 0;
        if (disposed || contextLost || !gl || !program || !tex) return;

        const dst = computeBackingDst(backingW, backingH, srcW, srcH, effectiveMode);

        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (!hasFrame || dst.x > 0 || dst.y > 0 || dst.w < backingW || dst.h < backingH) {
            gl.viewport(0, 0, backingW, backingH);
            gl.clearColor(0, 0, 0, 1);
            gl.clear(gl.COLOR_BUFFER_BIT);
        }

        if (!hasFrame || !stagingU8 || srcW <= 0 || srcH <= 0) {
            return;
        }

        const wantLinear = (effectiveMode === 0 || effectiveMode === 1 || effectiveMode === 2) &&
                           (isWebGL2 || (isPow2(srcW) && isPow2(srcH)));

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);

        if (dirtyTex) {
            dirtyTex = false;
            const needAlloc = texW !== srcW || texH !== srcH || texBpp !== srcBpp;
            const sub = !needAlloc && hasDirtyRect &&
                        (dirtyX0 > 0 || dirtyY0 > 0 || dirtyX1 < srcW || dirtyY1 < srcH);
            const ux = sub ? dirtyX0 : 0;
            const uy = sub ? dirtyY0 : 0;
            const uw = sub ? (dirtyX1 - dirtyX0) : srcW;
            const uh = sub ? (dirtyY1 - dirtyY0) : srcH;
            hasDirtyRect = false;

            gl.pixelStorei(gl.UNPACK_ALIGNMENT, srcBpp === 16 ? 2 : 4);
            if (srcBpp === 16) {
                const count = srcW * srcH;
                const view = stagingU16.subarray(0, count);
                if (needAlloc) {
                    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, srcW, srcH, 0, gl.RGB, gl.UNSIGNED_SHORT_5_6_5, view);
                } else if (sub && isWebGL2) {
                    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, srcW);
                    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, ux);
                    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, uy);
                    gl.texSubImage2D(gl.TEXTURE_2D, 0, ux, uy, uw, uh, gl.RGB, gl.UNSIGNED_SHORT_5_6_5, view);
                    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
                    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
                    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
                } else if (sub) {
                    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, uy, srcW, uh, gl.RGB, gl.UNSIGNED_SHORT_5_6_5,
                                     stagingU16.subarray(uy * srcW, (uy + uh) * srcW));
                } else {
                    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, srcW, srcH, gl.RGB, gl.UNSIGNED_SHORT_5_6_5, view);
                }
            } else {
                const byteLen = srcW * srcH * 4;
                const view = stagingU8.subarray(0, byteLen);
                if (needAlloc) {
                    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, srcW, srcH, 0, gl.RGBA, gl.UNSIGNED_BYTE, view);
                } else if (sub && isWebGL2) {
                    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, srcW);
                    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, ux);
                    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, uy);
                    gl.texSubImage2D(gl.TEXTURE_2D, 0, ux, uy, uw, uh, gl.RGBA, gl.UNSIGNED_BYTE, view);
                    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
                    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
                    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
                } else if (sub) {
                    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, uy, srcW, uh, gl.RGBA, gl.UNSIGNED_BYTE,
                                     stagingU8.subarray(uy * srcW * 4, (uy + uh) * srcW * 4));
                } else {
                    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, srcW, srcH, gl.RGBA, gl.UNSIGNED_BYTE, view);
                }
            }
            texW = srcW;
            texH = srcH;
            texBpp = srcBpp;
        }

        if (wantLinear !== texFilterLinear || drawsCompleted === 0) {
            const flt = wantLinear ? gl.LINEAR : gl.NEAREST;
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, flt);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, flt);
            texFilterLinear = wantLinear;
        }

        // WebGL viewport origin is bottom-left; flip y from top-down dst rect
        const vpY = backingH - (dst.y + dst.h);
        gl.viewport(dst.x, vpY, dst.w, dst.h);

        gl.useProgram(program);
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.enableVertexAttribArray(locs.aPos);
        gl.vertexAttribPointer(locs.aPos, 2, gl.FLOAT, false, 16, 0);
        gl.enableVertexAttribArray(locs.aUv);
        gl.vertexAttribPointer(locs.aUv, 2, gl.FLOAT, false, 16, 8);

        gl.uniform1i(locs.uTex, 0);
        gl.uniform2f(locs.uTexSize, srcW, srcH);
        gl.uniform2f(locs.uDstSize, dst.w, dst.h);
        gl.uniform1i(locs.uIsBGRX, srcBpp === 32 ? 1 : 0);
        // If WebGL1 fell back to NEAREST for NPOT, use mode 3 semantics in shader
        const shaderMode = (!wantLinear && (effectiveMode === 0 || effectiveMode === 1)) ? 3 : effectiveMode;
        gl.uniform1i(locs.uMode, shaderMode);

        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        pendingUploadCount = 0;
        drawsCompleted++;
    }

    function recordPresentSample(dirtyPx, fullPx) {
        const now = performance.now();
        const gap = lastPresentTs > 0 ? now - lastPresentTs : 0;
        lastPresentTs = now;
        presentSamples.push({ ts: now, gap, dirtyPx, fullPx });
        if (presentSamples.length > 120) presentSamples.shift();
        const cutoff = now - 3000;
        while (presentSamples.length > 2 && presentSamples[0].ts < cutoff) {
            presentSamples.shift();
        }
    }

    function markDirty(rx, ry, rw, rh) {
        const x0 = Math.max(0, rx | 0);
        const y0 = Math.max(0, ry | 0);
        const x1 = Math.min(srcW, (rx + rw) | 0);
        const y1 = Math.min(srcH, (ry + rh) | 0);
        if (x0 >= x1 || y0 >= y1) return;
        if (!hasDirtyRect) {
            dirtyX0 = x0; dirtyY0 = y0; dirtyX1 = x1; dirtyY1 = y1;
            hasDirtyRect = true;
        } else {
            if (x0 < dirtyX0) dirtyX0 = x0;
            if (y0 < dirtyY0) dirtyY0 = y0;
            if (x1 > dirtyX1) dirtyX1 = x1;
            if (y1 > dirtyY1) dirtyY1 = y1;
        }
    }

    function presentRect(HEAPU8, fbPtr, w, h, bpp, rx, ry, rw, rh, dx, dy, dw, dh, mode, cw, ch) {
        if (disposed || !HEAPU8 || !fbPtr || w <= 0 || h <= 0) return;
        if (bpp !== 16 && bpp !== 32) return;

        const bppBytes = bpp === 16 ? 2 : 4;
        const fullBytes = w * h * bppBytes;
        const ptr = fbPtr >>> 0;

        const resized = !hasFrame || srcW !== (w | 0) || srcH !== (h | 0) || srcBpp !== (bpp | 0);
        if (resized) {
            rx = 0; ry = 0; rw = w; rh = h;
        }
        if (rx < 0 || ry < 0 || rw <= 0 || rh <= 0 || rx + rw > w || ry + rh > h) return;

        const srcBytes = rw * rh * bppBytes;
        if (ptr + srcBytes > HEAPU8.byteLength) return;

        ensureStaging(fullBytes);
        if (rx === 0 && rw === w) {
            stagingU8.set(HEAPU8.subarray(ptr, ptr + srcBytes), ry * w * bppBytes);
        } else {
            const rowBytes = rw * bppBytes;
            const dstStride = w * bppBytes;
            for (let row = 0; row < rh; row++) {
                const sOff = ptr + row * rowBytes;
                const dOff = (ry + row) * dstStride + rx * bppBytes;
                stagingU8.set(HEAPU8.subarray(sOff, sOff + rowBytes), dOff);
            }
        }

        srcW = w | 0;
        srcH = h | 0;
        srcBpp = bpp | 0;
        hasFrame = true;
        dirtyTex = true;
        markDirty(rx, ry, rw, rh);

        if (!userModePinned) {
            const m = normalizeMode(mode);
            if (m >= 0) effectiveMode = m;
        }

        if (dw > 0 && dh > 0 && cw > 0 && ch > 0) {
            lastSrcMap = { dx, dy, dw, dh, cw, ch };
        }

        framesPresented++;
        if (pendingUploadCount > 0) droppedCoalesced++;
        pendingUploadCount++;
        recordPresentSample(rw * rh, w * h);

        const stateKey = `${srcW},${srcH},${effectiveMode},${lastSrcMap.dx},${lastSrcMap.dy},${lastSrcMap.dw},${lastSrcMap.dh},${lastSrcMap.cw},${lastSrcMap.ch}`;
        if (framesPresented === 1 || stateKey !== fullRectStateKey) {
            fullRectStateKey = stateKey;
            if (framesPresented === 1) lastNotifiedKey = '';
            updateRects(cachedRect);
        }
        scheduleDraw();
    }

    function present(HEAPU8, fbPtr, w, h, bpp, dx, dy, dw, dh, mode, cw, ch) {
        presentRect(HEAPU8, fbPtr, w, h, bpp, 0, 0, w, h, dx, dy, dw, dh, mode, cw, ch);
    }

    function setScalingMode(mode) {
        const m = normalizeMode(mode);
        if (m < 0) return false;
        userMode = m;
        userModePinned = true;
        effectiveMode = m;
        updateRects();
        scheduleDraw();
        return true;
    }

    function getLetterboxRect() {
        return {
            x: vpRect.x,
            y: vpRect.y,
            w: vpRect.w,
            h: vpRect.h,
            left: vpRect.x,
            top: vpRect.y,
            width: vpRect.w,
            height: vpRect.h,
        };
    }

    function getStats() {
        const now = performance.now();
        const cutoff = now - 3000;
        let count = 0, gapSum = 0, maxGap = 0, dirtySum = 0, fullSum = 0;
        for (let i = 0; i < presentSamples.length; i++) {
            const s = presentSamples[i];
            if (s.ts < cutoff) continue;
            count++;
            if (s.gap > 0) {
                gapSum += s.gap;
                if (s.gap > maxGap) maxGap = s.gap;
            }
            dirtySum += s.dirtyPx;
            fullSum += s.fullPx;
        }
        const presentFps = count >= 2 ? (count - 1) / Math.max(0.05, (presentSamples[presentSamples.length - 1].ts - presentSamples[presentSamples.length - count].ts) / 1000) : 0;
        const avgGapMs = count >= 2 ? gapSum / (count - 1) : 0;
        const dirtyPct = fullSum > 0 ? Math.min(100, (dirtySum / fullSum) * 100) : 100;
        return {
            framesPresented,
            drawsCompleted,
            droppedCoalesced,
            presentFps,
            avgGapMs,
            maxGapMs: maxGap,
            dirtyPct,
            width: srcW,
            height: srcH,
            bpp: srcBpp,
            backingW,
            backingH,
            cssW,
            cssH,
            dpr,
            scalingMode: SCALING_MODES[effectiveMode] || 'sharp',
            backend: isWebGL2 ? 'webgl2' : 'webgl1',
            contextLost,
        };
    }

    function onContextLost(e) {
        e.preventDefault();
        contextLost = true;
        if (rafId) {
            window.cancelAnimationFrame(rafId);
            rafId = 0;
        }
    }

    function onContextRestored() {
        contextLost = false;
        try {
            initGL();
            scheduleDraw();
        } catch (_e) {
            contextLost = true;
        }
    }

    function onResize() {
        if (disposed) return;
        syncBackingSize();
        scheduleDraw();
    }

    canvas.addEventListener('webglcontextlost', onContextLost, false);
    canvas.addEventListener('webglcontextrestored', onContextRestored, false);

    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
        ro = new ResizeObserver(onResize);
        ro.observe(canvas);
    }
    window.addEventListener('resize', onResize, false);

    initGL();
    syncBackingSize();
    scheduleDraw();

    function dispose() {
        if (disposed) return;
        disposed = true;
        if (rafId) {
            window.cancelAnimationFrame(rafId);
            rafId = 0;
        }
        if (ro) {
            ro.disconnect();
            ro = null;
        }
        window.removeEventListener('resize', onResize, false);
        canvas.removeEventListener('webglcontextlost', onContextLost, false);
        canvas.removeEventListener('webglcontextrestored', onContextRestored, false);
        if (gl && !contextLost) {
            if (tex) gl.deleteTexture(tex);
            if (vbo) gl.deleteBuffer(vbo);
            if (program) gl.deleteProgram(program);
        }
        tex = null;
        vbo = null;
        program = null;
        stagingU8 = null;
        stagingU16 = null;
    }

    return {
        present,
        presentRect,
        setScalingMode,
        getLetterboxRect,
        getStats,
        dispose,
    };
}
