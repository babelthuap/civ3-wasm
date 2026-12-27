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
 *   5 = fsr     (WebGL2 2-pass AMD FSR 1.0 EASU + RCAS; falls back to sharp on WebGL1)
 *   6 = xbrz    (WebGL2 YUV-weighted 5x5 xBRZ edge-directed upscaler; falls back to sharp on WebGL1)
 *
 * Coalesces frame uploads and draws via requestAnimationFrame and copies each
 * incoming framebuffer into a reusable staging buffer so Wasm memory.grow or
 * burst presents never tear or read detached buffers.
 */

export const SCALING_MODES = ['sharp', 'smooth', 'crt', 'nearest', 'integer', 'fsr', 'xbrz'];

/* ---- WebGL1/2 standard shader (modes 0..4) ---- */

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

/* ---- WebGL2 GLSL ES 3.00 shaders: AMD FSR 1.0 (EASU + RCAS) and xBRZ ---- */

const VERT_300 = `#version 300 es
in vec2 aPos;
in vec2 aUv;
out vec2 vUv;
void main() {
    vUv = aUv;
    gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

// Pass 1: AMD FSR 1.0 EASU (12-tap edge-adaptive directional Lanczos2 with anti-ringing clamp)
const FSR_EASU_FRAG_300 = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform int uIsBGRX;

vec3 fetchRGB(ivec2 p, ivec2 maxP) {
    vec4 c = texelFetch(uTex, clamp(p, ivec2(0), maxP), 0);
    return (uIsBGRX == 1) ? vec3(c.b, c.g, c.r) : c.rgb;
}

float luma(vec3 c) {
    return c.b * 0.5 + c.r * 0.5 + c.g;
}

void easuSet(
    inout vec2 dir,
    inout float len,
    float w,
    float lA, float lB, float lC, float lD, float lE
) {
    float dc = lD - lC;
    float cb = lC - lB;
    float lenX = max(abs(dc), abs(cb));
    float dirX = lD - lB;
    dir.x += dirX * w;
    lenX = clamp(lenX > 1e-5 ? abs(dirX) / lenX : 0.0, 0.0, 1.0);
    lenX *= lenX;
    len += lenX * w;

    float ec = lE - lC;
    float ca = lC - lA;
    float lenY = max(abs(ec), abs(ca));
    float dirY = lE - lA;
    dir.y += dirY * w;
    lenY = clamp(lenY > 1e-5 ? abs(dirY) / lenY : 0.0, 0.0, 1.0);
    lenY *= lenY;
    len += lenY * w;
}

void easuTap(
    inout vec3 aC,
    inout float aW,
    vec2 off,
    vec2 dir,
    vec2 len2,
    float lob,
    float clp,
    vec3 c
) {
    vec2 v;
    v.x = off.x * dir.x + off.y * dir.y;
    v.y = off.x * (-dir.y) + off.y * dir.x;
    v *= len2;
    float d2 = min(dot(v, v), clp);
    float wB = 0.4 * d2 - 1.0;
    float wA = lob * d2 - 1.0;
    wB *= wB;
    wA *= wA;
    wB = 1.5625 * wB - 0.5625;
    float w = wB * wA;
    aC += c * w;
    aW += w;
}

void main() {
    ivec2 maxP = ivec2(uTexSize) - ivec2(1);
    vec2 pp = vUv * uTexSize - vec2(0.5);
    vec2 fp = floor(pp);
    pp -= fp;
    ivec2 b = ivec2(fp);

    // 12-tap cross pattern
    //   b c
    // e f g h
    // i j k l
    //   n o
    vec3 cB = fetchRGB(b + ivec2( 0, -1), maxP);
    vec3 cC = fetchRGB(b + ivec2( 1, -1), maxP);
    vec3 cE = fetchRGB(b + ivec2(-1,  0), maxP);
    vec3 cF = fetchRGB(b + ivec2( 0,  0), maxP);
    vec3 cG = fetchRGB(b + ivec2( 1,  0), maxP);
    vec3 cH = fetchRGB(b + ivec2( 2,  0), maxP);
    vec3 cI = fetchRGB(b + ivec2(-1,  1), maxP);
    vec3 cJ = fetchRGB(b + ivec2( 0,  1), maxP);
    vec3 cK = fetchRGB(b + ivec2( 1,  1), maxP);
    vec3 cL = fetchRGB(b + ivec2( 2,  1), maxP);
    vec3 cN = fetchRGB(b + ivec2( 0,  2), maxP);
    vec3 cO = fetchRGB(b + ivec2( 1,  2), maxP);

    float bL = luma(cB), cL_ = luma(cC);
    float eL = luma(cE), fL = luma(cF), gL = luma(cG), hL = luma(cH);
    float iL = luma(cI), jL = luma(cJ), kL = luma(cK), lL = luma(cL);
    float nL = luma(cN), oL = luma(cO);

    vec2 dir = vec2(0.0);
    float len = 0.0;
    easuSet(dir, len, (1.0 - pp.x) * (1.0 - pp.y), bL, eL, fL, gL, jL);
    easuSet(dir, len,        pp.x  * (1.0 - pp.y), cL_, fL, gL, hL, kL);
    easuSet(dir, len, (1.0 - pp.x) *        pp.y , fL, iL, jL, kL, nL);
    easuSet(dir, len,        pp.x  *        pp.y , gL, jL, kL, lL, oL);

    float dirR = dot(dir, dir);
    if (dirR < 1e-6) {
        dir = vec2(1.0, 0.0);
    } else {
        dir *= inversesqrt(dirR);
    }

    len = len * 0.5;
    len *= len;
    float stretch = dot(dir, dir) / max(abs(dir.x), abs(dir.y));
    vec2 len2 = vec2(1.0 + (stretch - 1.0) * len, 1.0 - 0.5 * len);
    float lob = 0.5 - 0.29 * len;
    float clp = 1.0 / lob;

    vec3 min4 = min(min(cF, cG), min(cJ, cK));
    vec3 max4 = max(max(cF, cG), max(cJ, cK));

    vec3 aC = vec3(0.0);
    float aW = 0.0;
    easuTap(aC, aW, vec2( 0.0, -1.0) - pp, dir, len2, lob, clp, cB);
    easuTap(aC, aW, vec2( 1.0, -1.0) - pp, dir, len2, lob, clp, cC);
    easuTap(aC, aW, vec2(-1.0,  0.0) - pp, dir, len2, lob, clp, cE);
    easuTap(aC, aW, vec2( 0.0,  0.0) - pp, dir, len2, lob, clp, cF);
    easuTap(aC, aW, vec2( 1.0,  0.0) - pp, dir, len2, lob, clp, cG);
    easuTap(aC, aW, vec2( 2.0,  0.0) - pp, dir, len2, lob, clp, cH);
    easuTap(aC, aW, vec2(-1.0,  1.0) - pp, dir, len2, lob, clp, cI);
    easuTap(aC, aW, vec2( 0.0,  1.0) - pp, dir, len2, lob, clp, cJ);
    easuTap(aC, aW, vec2( 1.0,  1.0) - pp, dir, len2, lob, clp, cK);
    easuTap(aC, aW, vec2( 2.0,  1.0) - pp, dir, len2, lob, clp, cL);
    easuTap(aC, aW, vec2( 0.0,  2.0) - pp, dir, len2, lob, clp, cN);
    easuTap(aC, aW, vec2( 1.0,  2.0) - pp, dir, len2, lob, clp, cO);

    vec3 col = clamp(aC / max(aW, 1e-5), min4, max4);
    fragColor = vec4(col, 1.0);
}
`;

// Pass 2: AMD FSR 1.0 RCAS (5-tap contrast-adaptive sharpening)
const FSR_RCAS_FRAG_300 = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;
uniform vec2 uDstSize;
uniform float uSharpness;

float luma(vec3 c) {
    return c.b * 0.5 + c.r * 0.5 + c.g;
}

void main() {
    ivec2 maxP = ivec2(uDstSize) - ivec2(1);
    ivec2 p = clamp(ivec2(vUv * uDstSize), ivec2(0), maxP);

    vec3 b = texelFetch(uTex, clamp(p + ivec2( 0, -1), ivec2(0), maxP), 0).rgb;
    vec3 d = texelFetch(uTex, clamp(p + ivec2(-1,  0), ivec2(0), maxP), 0).rgb;
    vec3 e = texelFetch(uTex, p, 0).rgb;
    vec3 f = texelFetch(uTex, clamp(p + ivec2( 1,  0), ivec2(0), maxP), 0).rgb;
    vec3 h = texelFetch(uTex, clamp(p + ivec2( 0,  1), ivec2(0), maxP), 0).rgb;

    float bL = luma(b), dL = luma(d), eL = luma(e), fL = luma(f), hL = luma(h);
    float mn4L = min(min(bL, dL), min(fL, hL));
    float mx4L = max(max(bL, dL), max(fL, hL));

    float hitMin = min(mn4L, eL) / max(4.0 * mx4L, 1e-5);
    float hitMax = (1.0 - max(mx4L, eL)) / max(4.0 * mn4L - 4.0, -1e-5);
    float lobe = max(-hitMin, hitMax);
    float sharp = exp2(-uSharpness);
    float w = clamp(lobe, -0.1875, 0.0) * sharp;

    vec3 nz = (b + d + f + h) * w + e;
    vec3 col = clamp(nz / max(4.0 * w + 1.0, 1e-5), 0.0, 1.0);

    fragColor = vec4(col, 1.0);
}
`;

// Single-pass YUV-weighted 5x5 xBRZ-style edge-directed upscaler
const XBRZ_FRAG_300 = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;
uniform vec2 uTexSize;
uniform int uIsBGRX;

vec3 fetchRGB(ivec2 p, ivec2 maxP) {
    vec4 c = texelFetch(uTex, clamp(p, ivec2(0), maxP), 0);
    return (uIsBGRX == 1) ? vec3(c.b, c.g, c.r) : c.rgb;
}

float df(vec3 a, vec3 b) {
    vec3 d = abs(a - b);
    return dot(d, vec3(0.299, 0.587, 0.114)) * 48.0 +
           abs(d.r - d.b) * 7.0 +
           abs(d.g - 0.5 * (d.r + d.b)) * 6.0;
}

bool eq(vec3 a, vec3 b) {
    return df(a, b) < 2.4;
}

vec3 blendCorner(vec3 e, vec3 f, vec3 h, vec3 d, vec3 b, vec3 c, vec3 g, vec3 i,
                 vec3 a, vec3 f4, vec3 h5, vec3 d0, vec3 b1, vec3 i4, vec3 i5, vec2 fp) {
    // Evaluate corner SE (between F and H) in local oriented coordinates
    vec3 res = e;
    if (eq(e, h) || eq(e, f)) return res;

    float e_d = df(e, c) + df(e, g) + df(i, h5) + df(i, f4) + 4.0 * df(h, f);
    float d_d = df(h, d) + df(h, i5) + df(f, i4) + df(f, b) + 4.0 * df(e, i);

    if (e_d < d_d) {
        float distFG = df(f, g);
        float distHC = df(h, c);
        bool shallow = (2.1 * distFG <= distHC) && !eq(e, g) && !eq(d, g);
        bool steep   = (distFG >= 2.1 * distHC) && !eq(e, c) && !eq(b, c);
        vec3 px = (df(e, f) <= df(e, h)) ? f : h;
        float k = 0.0;
        float linePos = fp.x + fp.y;
        if (shallow && steep) {
            k = smoothstep(1.15, 1.55, linePos + 0.22);
        } else if (shallow) {
            k = smoothstep(1.22, 1.55, fp.x * 0.5 + fp.y);
        } else if (steep) {
            k = smoothstep(1.22, 1.55, fp.x + fp.y * 0.5);
        } else {
            k = smoothstep(1.38, 1.62, linePos);
        }
        // Only apply strong diagonal blend if corner differs cleanly from center
        float fg = 1.0 - smoothstep(0.0, 12.0, df(f, h));
        res = mix(e, px, k * max(0.35, fg));
    }
    return res;
}

void main() {
    ivec2 maxP = ivec2(uTexSize) - ivec2(1);
    vec2 t = vUv * uTexSize;
    ivec2 ip = ivec2(floor(t));
    vec2 fp = fract(t);

    // 5x5 neighborhood around E
    //     a1 b1 c1
    //  a0  a  b  c  c4
    //  d0  d  e  f  f4
    //  g0  g  h  i  i4
    //     g5 h5 i5
    vec3 e  = fetchRGB(ip, maxP);
    vec3 a  = fetchRGB(ip + ivec2(-1, -1), maxP);
    vec3 b  = fetchRGB(ip + ivec2( 0, -1), maxP);
    vec3 c  = fetchRGB(ip + ivec2( 1, -1), maxP);
    vec3 d  = fetchRGB(ip + ivec2(-1,  0), maxP);
    vec3 f  = fetchRGB(ip + ivec2( 1,  0), maxP);
    vec3 g  = fetchRGB(ip + ivec2(-1,  1), maxP);
    vec3 h  = fetchRGB(ip + ivec2( 0,  1), maxP);
    vec3 i  = fetchRGB(ip + ivec2( 1,  1), maxP);

    vec3 b1 = fetchRGB(ip + ivec2( 0, -2), maxP);
    vec3 d0 = fetchRGB(ip + ivec2(-2,  0), maxP);
    vec3 f4 = fetchRGB(ip + ivec2( 2,  0), maxP);
    vec3 h5 = fetchRGB(ip + ivec2( 0,  2), maxP);
    vec3 c4 = fetchRGB(ip + ivec2( 2, -1), maxP);
    vec3 g0 = fetchRGB(ip + ivec2(-2,  1), maxP);
    vec3 i4 = fetchRGB(ip + ivec2( 2,  1), maxP);
    vec3 i5 = fetchRGB(ip + ivec2( 1,  2), maxP);
    vec3 a0 = fetchRGB(ip + ivec2(-2, -1), maxP);
    vec3 a1 = fetchRGB(ip + ivec2(-1, -2), maxP);
    vec3 c1 = fetchRGB(ip + ivec2( 1, -2), maxP);
    vec3 g5 = fetchRGB(ip + ivec2(-1,  2), maxP);

    vec3 col;
    if (fp.x >= 0.5 && fp.y >= 0.5) {
        // SE quadrant
        col = blendCorner(e, f, h, d, b, c, g, i, a, f4, h5, d0, b1, i4, i5, fp);
    } else if (fp.x < 0.5 && fp.y >= 0.5) {
        // SW quadrant (mirror X)
        vec2 mfp = vec2(1.0 - fp.x, fp.y);
        col = blendCorner(e, d, h, f, b, a, i, g, c, d0, h5, f4, b1, g0, g5, mfp);
    } else if (fp.x >= 0.5 && fp.y < 0.5) {
        // NE quadrant (mirror Y)
        vec2 mfp = vec2(fp.x, 1.0 - fp.y);
        col = blendCorner(e, f, b, d, h, i, a, c, g, f4, b1, d0, h5, c4, c1, mfp);
    } else {
        // NW quadrant (mirror X & Y)
        vec2 mfp = vec2(1.0 - fp.x, 1.0 - fp.y);
        col = blendCorner(e, d, b, f, h, g, c, a, i, d0, b1, f4, h5, a0, a1, mfp);
    }

    fragColor = vec4(col, 1.0);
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
    let locs = null;
    let fsrEasuProg = null;
    let fsrEasuLocs = null;
    let fsrRcasProg = null;
    let fsrRcasLocs = null;
    let xbrzProg = null;
    let xbrzLocs = null;
    let advancedShadersReady = false;

    let vbo = null;
    let vboPass1 = null;
    let tex = null;
    let fsrFbo = null;
    let fsrTex = null;
    let fsrW = 0;
    let fsrH = 0;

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

    let userMode = isWebGL2 ? 5 : 0; // default: fsr on WebGL2, sharp on WebGL1
    let userModePinned = false;
    let effectiveMode = isWebGL2 ? 5 : 0;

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

    function bindQuad(buffer, l) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.enableVertexAttribArray(l.aPos);
        gl.vertexAttribPointer(l.aPos, 2, gl.FLOAT, false, 16, 0);
        gl.enableVertexAttribArray(l.aUv);
        gl.vertexAttribPointer(l.aUv, 2, gl.FLOAT, false, 16, 8);
    }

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

        advancedShadersReady = false;
        fsrEasuProg = null;
        fsrRcasProg = null;
        xbrzProg = null;
        if (isWebGL2) {
            try {
                fsrEasuProg = createProgram(gl, VERT_300, FSR_EASU_FRAG_300);
                fsrEasuLocs = {
                    aPos: gl.getAttribLocation(fsrEasuProg, 'aPos'),
                    aUv: gl.getAttribLocation(fsrEasuProg, 'aUv'),
                    uTex: gl.getUniformLocation(fsrEasuProg, 'uTex'),
                    uTexSize: gl.getUniformLocation(fsrEasuProg, 'uTexSize'),
                    uIsBGRX: gl.getUniformLocation(fsrEasuProg, 'uIsBGRX'),
                };
                fsrRcasProg = createProgram(gl, VERT_300, FSR_RCAS_FRAG_300);
                fsrRcasLocs = {
                    aPos: gl.getAttribLocation(fsrRcasProg, 'aPos'),
                    aUv: gl.getAttribLocation(fsrRcasProg, 'aUv'),
                    uTex: gl.getUniformLocation(fsrRcasProg, 'uTex'),
                    uDstSize: gl.getUniformLocation(fsrRcasProg, 'uDstSize'),
                    uSharpness: gl.getUniformLocation(fsrRcasProg, 'uSharpness'),
                };
                xbrzProg = createProgram(gl, VERT_300, XBRZ_FRAG_300);
                xbrzLocs = {
                    aPos: gl.getAttribLocation(xbrzProg, 'aPos'),
                    aUv: gl.getAttribLocation(xbrzProg, 'aUv'),
                    uTex: gl.getUniformLocation(xbrzProg, 'uTex'),
                    uTexSize: gl.getUniformLocation(xbrzProg, 'uTexSize'),
                    uIsBGRX: gl.getUniformLocation(xbrzProg, 'uIsBGRX'),
                };
                advancedShadersReady = true;
            } catch (err) {
                console.warn('[webgl] WebGL2 FSR/xBRZ shader init failed, falling back to sharp:', err);
                if (fsrEasuProg) { gl.deleteProgram(fsrEasuProg); fsrEasuProg = null; }
                if (fsrRcasProg) { gl.deleteProgram(fsrRcasProg); fsrRcasProg = null; }
                if (xbrzProg) { gl.deleteProgram(xbrzProg); xbrzProg = null; }
                if (effectiveMode === 5 || effectiveMode === 6) effectiveMode = 0;
            }
        }

        // Fullscreen triangle strip for final draw: (x, y, u, v), top-down image origin (v=0 at top)
        const verts = new Float32Array([
            -1, -1, 0, 1,
             1, -1, 1, 1,
            -1,  1, 0, 0,
             1,  1, 1, 0,
        ]);
        vbo = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);

        // Fullscreen triangle strip for Pass 1 FBO: unflipped UV so row 0 of source maps to row 0 of FBO texture
        const vertsPass1 = new Float32Array([
            -1, -1, 0, 0,
             1, -1, 1, 0,
            -1,  1, 0, 1,
             1,  1, 1, 1,
        ]);
        vboPass1 = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, vboPass1);
        gl.bufferData(gl.ARRAY_BUFFER, vertsPass1, gl.STATIC_DRAW);

        tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        texFilterLinear = true;

        fsrFbo = null;
        fsrTex = null;
        fsrW = 0;
        fsrH = 0;

        texW = 0;
        texH = 0;
        texBpp = 0;
        if (hasFrame) dirtyTex = true;
    }

    function ensureFsrFbo(w, h) {
        if (w <= 0 || h <= 0) return false;
        if (fsrFbo && fsrTex && fsrW === w && fsrH === h) return true;
        if (fsrTex) { gl.deleteTexture(fsrTex); fsrTex = null; }
        if (fsrFbo) { gl.deleteFramebuffer(fsrFbo); fsrFbo = null; }

        fsrTex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, fsrTex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

        fsrFbo = gl.createFramebuffer();
        gl.bindFramebuffer(gl.FRAMEBUFFER, fsrFbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, fsrTex, 0);
        const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (!ok) {
            gl.deleteTexture(fsrTex); fsrTex = null;
            gl.deleteFramebuffer(fsrFbo); fsrFbo = null;
            fsrW = 0; fsrH = 0;
            return false;
        }
        fsrW = w;
        fsrH = h;
        return true;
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

        // Upload 1x framebuffer texture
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

        const wantLinear = (effectiveMode === 0 || effectiveMode === 1 || effectiveMode === 2) &&
                           (isWebGL2 || (isPow2(srcW) && isPow2(srcH)));

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        if (wantLinear !== texFilterLinear || drawsCompleted === 0) {
            const flt = wantLinear ? gl.LINEAR : gl.NEAREST;
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, flt);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, flt);
            texFilterLinear = wantLinear;
        }

        const vpY = backingH - (dst.y + dst.h);

        if (effectiveMode === 5 && advancedShadersReady && fsrEasuProg && fsrRcasProg && ensureFsrFbo(dst.w, dst.h)) {
            // Pass 1: FSR 1.0 EASU -> fsrFbo (unflipped UVs so fsrTex stays top-down)
            gl.bindFramebuffer(gl.FRAMEBUFFER, fsrFbo);
            gl.viewport(0, 0, dst.w, dst.h);
            gl.useProgram(fsrEasuProg);
            bindQuad(vboPass1, fsrEasuLocs);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.uniform1i(fsrEasuLocs.uTex, 0);
            gl.uniform2f(fsrEasuLocs.uTexSize, srcW, srcH);
            gl.uniform1i(fsrEasuLocs.uIsBGRX, srcBpp === 32 ? 1 : 0);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

            // Pass 2: FSR 1.0 RCAS -> screen
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(dst.x, vpY, dst.w, dst.h);
            gl.useProgram(fsrRcasProg);
            bindQuad(vbo, fsrRcasLocs);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, fsrTex);
            gl.uniform1i(fsrRcasLocs.uTex, 0);
            gl.uniform2f(fsrRcasLocs.uDstSize, dst.w, dst.h);
            gl.uniform1f(fsrRcasLocs.uSharpness, 0.25);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        } else if (effectiveMode === 6 && advancedShadersReady && xbrzProg) {
            // Single-pass xBRZ edge-directed upscaler
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(dst.x, vpY, dst.w, dst.h);
            gl.useProgram(xbrzProg);
            bindQuad(vbo, xbrzLocs);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.uniform1i(xbrzLocs.uTex, 0);
            gl.uniform2f(xbrzLocs.uTexSize, srcW, srcH);
            gl.uniform1i(xbrzLocs.uIsBGRX, srcBpp === 32 ? 1 : 0);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        } else {
            // Standard modes (0..4)
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(dst.x, vpY, dst.w, dst.h);
            gl.useProgram(program);
            bindQuad(vbo, locs);
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.uniform1i(locs.uTex, 0);
            gl.uniform2f(locs.uTexSize, srcW, srcH);
            gl.uniform2f(locs.uDstSize, dst.w, dst.h);
            gl.uniform1i(locs.uIsBGRX, srcBpp === 32 ? 1 : 0);
            const fallbackMode = (effectiveMode === 5 || effectiveMode === 6) ? 0 : effectiveMode;
            const shaderMode = (!wantLinear && (fallbackMode === 0 || fallbackMode === 1)) ? 3 : fallbackMode;
            gl.uniform1i(locs.uMode, shaderMode);
            gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        }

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
        effectiveMode = (isWebGL2 && advancedShadersReady) || (m !== 5 && m !== 6) ? m : 0;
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
            if (fsrFbo) gl.deleteFramebuffer(fsrFbo);
            if (fsrTex) gl.deleteTexture(fsrTex);
            if (tex) gl.deleteTexture(tex);
            if (vboPass1) gl.deleteBuffer(vboPass1);
            if (vbo) gl.deleteBuffer(vbo);
            if (xbrzProg) gl.deleteProgram(xbrzProg);
            if (fsrRcasProg) gl.deleteProgram(fsrRcasProg);
            if (fsrEasuProg) gl.deleteProgram(fsrEasuProg);
            if (program) gl.deleteProgram(program);
        }
        fsrFbo = null;
        fsrTex = null;
        tex = null;
        vboPass1 = null;
        vbo = null;
        xbrzProg = null;
        fsrRcasProg = null;
        fsrEasuProg = null;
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
