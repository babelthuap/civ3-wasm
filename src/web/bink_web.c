/*
 * bink_web.c - Civ3 WebAssembly BINKW32 shim backed by HTML5 <video> overlay.
 * Extracted from win32hle/bink.c so upstream pcrecomp stays game-agnostic.
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <fcntl.h>
#include "win32hle.h"

#define BINKFILEHANDLE 0x00800000u

static const char *g_error = "";
static void k_GetError(void) {                           /* a copy in guest memory, made once per message */
    static const char *copied_from;
    static uint32_t va;
    if (copied_from != g_error) va = hle_guest_strdup(g_error), copied_from = g_error;
    RET(va, 0);
}
static void k_SetSoundSystem(void) { RET(1, 2); }        /* (open, param): DirectSound, which is ours */
static void k_OpenDirectSound(void) { RET(0, 1); }
/* BinkDDSurfaceType(surface): the BINKSURFACE type of a DirectDraw surface */
static void k_DDSurfaceType(void) {
    uint8_t *px;
    int w, h, pitch, bpp;
    if (!hle_dd_surface_pixels(A32(0), &px, &w, &h, &pitch, &bpp)) RET(0xFFFFFFFFu, 1);
    RET(bpp == 16 ? 10u /* 565 */ : bpp == 32 ? 3u /* 32 */ : bpp == 24 ? 1u : 0u, 1);
}

#include <emscripten.h>
#include "hle_vfs.h"
/* In a browser the page plays the pre-transcoded WebM movie via an HTML5
 * <video> overlay (web/media_bridge.js), streaming directly from /assets/video/
 * with zero movie bytes allocated in the Wasm heap. State is exchanged through
 * a static pool slot holding uint32_t st[4] = { state, frame, paused, blocked }
 * where state is 0=init, 1=playing, 2=ended, 3=skipped, 4=error. */

#define WEB_VIDEO_SLOTS 4
#define WEB_VID_INIT    0u
#define WEB_VID_PLAYING 1u
#define WEB_VID_ENDED   2u
#define WEB_VID_SKIPPED 3u
#define WEB_VID_ERROR   4u

typedef struct {
    int used;
    int id;
    volatile uint32_t st[4];                               /* { state, frame, paused, blocked } */
    char url[256];
} web_video_t;

static web_video_t g_video_slots[WEB_VIDEO_SLOTS];

typedef struct {
    uint32_t Width, Height, Frames, FrameNum, LastFrameNum, FrameRate, FrameRateDiv, ReadError, OpenFlags, BinkType,
             Size, FrameSize, SndSize;
    uint32_t pad[64];
    web_video_t *slot;
    int id;
    uint32_t shown;                                        /* the frame BinkDoFrame last took */
    int paused;
    int wrapped;                                           /* past the last frame: FrameNum went back to 1 */
} bink_t;

static int g_movie_ids;
static void web_movie_ctl(int id, int what, int value) {
    MAIN_THREAD_ASYNC_EM_ASM({ if (Module['civ3VideoCtl']) Module['civ3VideoCtl']($0, $1, $2); }, id, what, value);
}

static void k_Open(void) {                               /* (name or handle, flags) */
    uint32_t flags = A32(1);
    if (flags & BINKFILEHANDLE) {
        g_error = "cannot open movie by handle on web";
        RET(0, 2);
    }
    const char *name = ASTR(0);
    hle_vfs_video_info_t info;
    memset(&info, 0, sizeof info);
    if (!name || !hle_vfs_lookup_video(name, &info) || !info.url[0]) {
        g_error = "cannot open the movie";
        RET(0, 2);
    }

    web_video_t *slot = NULL;
    for (int i = 0; i < WEB_VIDEO_SLOTS; i++) {
        if (!g_video_slots[i].used) { slot = &g_video_slots[i]; break; }
    }
    if (!slot) {
        slot = &g_video_slots[0];
        if (slot->id) web_movie_ctl(slot->id, 4, 0);
    }

    int id = ++g_movie_ids;
    if (id <= 0) id = g_movie_ids = 1;
    slot->used = 1;
    slot->id = id;
    for (int k = 0; k < 4; k++) __atomic_store_n(&slot->st[k], 0u, __ATOMIC_RELEASE);
    strncpy(slot->url, info.url, sizeof(slot->url) - 1);
    slot->url[sizeof(slot->url) - 1] = '\0';

    bink_t *b = (bink_t *)hle_alloc(sizeof *b);
    memset(b, 0, sizeof *b);
    b->Width = info.w;
    b->Height = info.h;
    b->Frames = info.frames ? info.frames : 1u;
    b->FrameRate = info.fps_num ? info.fps_num : 15u;
    b->FrameRateDiv = info.fps_den ? info.fps_den : 1u;
    b->FrameNum = 1;
    b->OpenFlags = flags;
    b->slot = slot;
    b->id = id;

    MAIN_THREAD_EM_ASM({
        if (Module['civ3VideoOpen'])
            Module['civ3VideoOpen']($0, $1, $2, $3, $4, $5, $6);
        else
            HEAPU32[$2 >> 2] = 4;
    }, b->id, slot->url, (uint32_t)(uintptr_t)slot->st,
       (int)b->Width, (int)b->Height,
       (double)b->FrameRate / (double)b->FrameRateDiv, (int)b->Frames);

    fprintf(stderr, "[bink] web video id=%d %s (%ux%u, %u frames at %u/%u fps)\n",
            b->id, slot->url, b->Width, b->Height, b->Frames, b->FrameRate, b->FrameRateDiv);
    RET(hle_va(b), 2);
}

static void k_Close(void) {
    bink_t *b = (bink_t *)APTR(0);
    if (!b) RETV(1);
    if (b->slot && b->slot->id == b->id) {
        web_movie_ctl(b->id, 4, 0);
        b->slot->used = 0;
    }
    hle_free(b);
    RETV(1);
}

static void k_DoFrame(void) {
    bink_t *b = (bink_t *)APTR(0);
    if (b) {
        if (b->slot) b->shown = __atomic_load_n(&b->slot->st[1], __ATOMIC_ACQUIRE);
        b->LastFrameNum = b->FrameNum;
    }
    RET(0, 1);
}

static void k_NextFrame(void) {
    bink_t *b = (bink_t *)APTR(0);
    if (b) {
        uint32_t state = b->slot ? __atomic_load_n(&b->slot->st[0], __ATOMIC_ACQUIRE) : WEB_VID_ERROR;
        uint32_t frame = b->slot ? __atomic_load_n(&b->slot->st[1], __ATOMIC_ACQUIRE) : b->FrameNum;
        if (state == WEB_VID_ENDED || state == WEB_VID_SKIPPED || state == WEB_VID_ERROR) {
            if (b->FrameNum < b->Frames) {
                b->FrameNum = b->Frames;
            } else {
                b->FrameNum = 1;
                b->wrapped = 1;
            }
        } else if (b->FrameNum >= b->Frames) {
            b->FrameNum = 1;
            b->wrapped = 1;
        } else {
            uint32_t f = frame + 1u;
            if (f > b->Frames) f = b->Frames;
            if (f <= b->FrameNum) f = b->FrameNum + 1u;
            b->FrameNum = f;
        }
    }
    RETV(1);
}

static void k_Wait(void) {                               /* nonzero while the next frame is not ready yet */
    bink_t *b = (bink_t *)APTR(0);
    if (!b || !b->slot) RET(0, 1);
    uint32_t state = __atomic_load_n(&b->slot->st[0], __ATOMIC_ACQUIRE);
    uint32_t frame = __atomic_load_n(&b->slot->st[1], __ATOMIC_ACQUIRE);
    uint32_t blocked = __atomic_load_n(&b->slot->st[3], __ATOMIC_ACQUIRE);
    if (state == WEB_VID_ENDED || state == WEB_VID_SKIPPED || state == WEB_VID_ERROR) RET(0, 1);
    if (b->paused || blocked) RET(1, 1);
    if (state == WEB_VID_INIT) RET(1, 1);
    RET(frame == b->shown ? 1u : 0u, 1);
}

static void k_Pause(void) {                              /* (bink, pause) -> the state */
    bink_t *b = (bink_t *)APTR(0);
    int p = A32(1) != 0;
    if (!b) RET(0, 2);
    if (p != b->paused && b->slot) web_movie_ctl(b->id, 1, p);
    b->paused = p;
    RET((uint32_t)p, 2);
}

static void k_SetVolume(void) {                          /* (bink, volume) 32768 is full */
    bink_t *b = (bink_t *)APTR(0);
    if (b && b->slot) {
        int v = (int)((int32_t)A32(1) * 1000 / 32768);
        web_movie_ctl(b->id, 2, v < 0 ? 0 : v > 1000 ? 1000 : v);
    }
    RET(0, 2);
}

static void k_Goto(void) {                               /* (bink, frame, flags) */
    bink_t *b = (bink_t *)APTR(0);
    if (b) {
        uint32_t to = A32(1) && A32(1) <= b->Frames ? A32(1) : 1;
        b->FrameNum = to, b->shown = 0, b->wrapped = 0;
        if (b->slot) {
            if (__atomic_load_n(&b->slot->st[0], __ATOMIC_ACQUIRE) == WEB_VID_ENDED)
                __atomic_store_n(&b->slot->st[0], WEB_VID_PLAYING, __ATOMIC_RELEASE);
            web_movie_ctl(b->id, 3, (int)to);
        }
    }
    RETV(3);
}

/* Video is rendered directly by the <video> overlay in JS. */
static void k_CopyToBuffer(void) { RET(0, 7); }

/* ---- BinkBuffer shims (modeled on native path) ---- */
typedef struct {
    uint32_t Width, Height, WindowWidth, WindowHeight, SurfaceType, Buffer;
    int32_t BufferPitch;
    uint32_t ClientOffsetX, ClientOffsetY, ScreenWidth, ScreenHeight, ScreenDepth;
    uint32_t pad[48];
    int destx, desty;
    int to_dd;
} binkbuf_t;
static int g_bink_to_dd;

static void k_BufferOpen(void) {                         /* (hwnd, width, height, flags) */
    binkbuf_t *b = (binkbuf_t *)hle_alloc(sizeof *b);
    memset(b, 0, sizeof *b);
    int sw, sh;
    const uint8_t *px; int pitch, bpp;
    uint32_t w = A32(1), h = A32(2);
    b->Width = b->WindowWidth = w;
    b->Height = b->WindowHeight = h;
    b->SurfaceType = 3;                                  /* BINKSURFACE32 */
    b->BufferPitch = (int32_t)(w * 4u);
    uint64_t bytes = ((uint64_t)w * (uint64_t)h + 1u) * 4u;
    b->Buffer = (bytes && bytes <= (64u << 20)) ? hle_va(hle_alloc((uint32_t)bytes)) : 0;
    b->to_dd = g_bink_to_dd;
    if (hle_gdi_window_frame(&px, &sw, &sh, &pitch, &bpp, NULL)) {
        b->ScreenWidth = (uint32_t)sw;
        b->ScreenHeight = (uint32_t)sh;
        b->ScreenDepth = (uint32_t)bpp;
    }
    RETP(b, 4);
}
static void k_BufferClose(void) {
    binkbuf_t *b = (binkbuf_t *)APTR(0);
    if (b) {
        if (b->Buffer) hle_free(hle_ptr(b->Buffer));
        hle_free(b);
    }
    RETV(1);
}
static void k_BufferLock(void) { RET(A32(0) != 0, 1); }
static void k_BufferUnlock(void) { RET(1, 1); }
static void k_BufferSetOffset(void) {
    binkbuf_t *b = (binkbuf_t *)APTR(0);
    if (b) b->destx = (int)A32(1), b->desty = (int)A32(2);
    RET(1, 3);
}
static void k_BufferBlit(void) { RETV(3); }
static void k_BufferSetDDPrimary(void) {
    binkbuf_t *b = (binkbuf_t *)APTR(0);
    if (b) b->to_dd = 1;
    g_bink_to_dd = 1;
    RET(1, 1);
}
static void k_BufferCheckWinPos(void) { RET(1, 3); }
static void k_GetRects(void) { RET(1, 2); }
static void k_SetIOSize(void) { RETV(1); }

const win32hle_shim win32hle_bink[] = {
    { "_BinkBufferOpen@16", k_BufferOpen }, { "_BinkBufferClose@4", k_BufferClose },
    { "_BinkBufferLock@4", k_BufferLock }, { "_BinkBufferUnlock@4", k_BufferUnlock },
    { "_BinkBufferSetOffset@12", k_BufferSetOffset }, { "_BinkBufferBlit@12", k_BufferBlit },
    { "_BinkBufferSetDDPrimary@4", k_BufferSetDDPrimary }, { "_BinkBufferCheckWinPos@12", k_BufferCheckWinPos },
    { "_BinkGetRects@8", k_GetRects }, { "_BinkSetIOSize@4", k_SetIOSize },
    { "_BinkOpen@8", k_Open }, { "_BinkClose@4", k_Close }, { "_BinkDoFrame@4", k_DoFrame },
    { "_BinkNextFrame@4", k_NextFrame }, { "_BinkWait@4", k_Wait }, { "_BinkCopyToBuffer@28", k_CopyToBuffer },
    { "_BinkGoto@12", k_Goto }, { "_BinkPause@8", k_Pause }, { "_BinkSetVolume@8", k_SetVolume },
    { "_BinkGetError@0", k_GetError }, { "_BinkSetSoundSystem@8", k_SetSoundSystem },
    { "_BinkOpenDirectSound@4", k_OpenDirectSound }, { "_BinkDDSurfaceType@4", k_DDSurfaceType },
    { 0, 0 } };
