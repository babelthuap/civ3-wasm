/*
 * mss_web.c - Civ3 WebAssembly Miles (mss32.dll) shim backed by HTML5 <audio>.
 * Extracted from win32hle/mss.c so upstream pcrecomp stays game-agnostic.
 */
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <emscripten.h>
#include "hle_vfs.h"
#include "win32hle.h"


/* ---- files and memory ---- */
static void a_startup(void) { RET(1, 0); }
static void a_shutdown(void) { RETV(0); }
static void a_set_redist_directory(void) { static char dir[260]; RETP(dir, 1); }   /* the previous one */
static void a_mem_alloc_lock(void) { RETP(hle_alloc(A32(0)), 1); }
static void a_mem_free_lock(void) { hle_free(APTR(0)); RETV(1); }
static long whole_file(const char *name, void *dest, void **out) {   /* its size; read into dest or a new block */
    char host[1024];
    FILE *f = name && hle_host_path(name, host, sizeof host) ? fopen(host, "rb") : NULL;
    long n = -1;
    if (f && fseek(f, 0, SEEK_END) == 0) n = ftell(f), rewind(f);
    if (f && out && n >= 0) {
        *out = dest ? dest : hle_alloc((uint32_t)n);
        if (*out && fread(*out, 1, (size_t)n, f) != (size_t)n) { if (!dest) hle_free(*out); *out = NULL; }
    }
    if (f) fclose(f);
    return n;
}
/* Out-of-heap HTML5 <audio> backend for Civilization III's music streams.
 * _AIL_file_size / _AIL_file_read return a 512-byte mp3_stub_t describing the
 * /assets/music/<id>.mp3 URL without pulling any MP3 bytes into Wasm RAM. */
extern int hle_dsound_bind_music(const void *ptr, int music_id);

#define MP3_STUB_SIZE  512u
#define MP3_STUB_MAGIC "C3MP3STB"
#define WEB_MUSIC_SLOTS 16
#define WEB_MUS_INIT    0u
#define WEB_MUS_PLAYING 1u
#define WEB_MUS_ENDED   2u
#define WEB_MUS_PAUSED  3u
#define WEB_MUS_ERROR   4u

typedef struct {
    uint8_t  sync[4];                                    /* 0xFF, 0xFB, 0x90, 0x00 (MPEG1-L3) */
    char     magic[8];                                   /* "C3MP3STB" */
    uint32_t id;
    uint32_t real_size;
    uint32_t duration_ms;
    uint32_t rate;
    uint32_t ch;
    uint32_t bitrate;
    char     url[256];
    uint8_t  pad[512 - 4 - 8 - 6 * 4 - 256];
} mp3_stub_t;

_Static_assert(sizeof(mp3_stub_t) == MP3_STUB_SIZE, "mp3_stub_t must be 512 bytes");

typedef struct {
    int used;
    int id;
    volatile uint32_t st[4];                             /* { state, pos_ms, dur_ms, blocked } */
    char url[256];
} web_music_t;

static web_music_t g_music_slots[WEB_MUSIC_SLOTS];
static int g_music_seq;

void hle_mss_music_ctl(int music_id, int cmd, int val) {
    if (music_id <= 0) return;
    MAIN_THREAD_ASYNC_EM_ASM({
        if (Module['civ3MusicCtl']) Module['civ3MusicCtl']($0, $1, $2);
    }, music_id, cmd, val);
}

static void fill_mp3_stub(mp3_stub_t *st, const hle_vfs_music_info_t *info) {
    memset(st, 0, sizeof *st);
    st->sync[0] = 0xFF;
    st->sync[1] = 0xFB;
    st->sync[2] = 0x90;
    st->sync[3] = 0x00;
    memcpy(st->magic, MP3_STUB_MAGIC, 8);
    st->id = info->id;
    st->real_size = info->real_size;
    st->duration_ms = info->duration_ms;
    st->rate = info->rate ? info->rate : 44100u;
    st->ch = info->ch ? info->ch : 2u;
    st->bitrate = info->bitrate ? info->bitrate : 128000u;
    strncpy(st->url, info->url, sizeof(st->url) - 1);
    st->url[sizeof(st->url) - 1] = '\0';
}

static void a_file_size(void) {
    const char *name = ASTR(0);
    hle_vfs_music_info_t info;
    memset(&info, 0, sizeof info);
    if (name && hle_vfs_lookup_music(name, &info) && info.url[0]) {
        RET(MP3_STUB_SIZE, 1);
    }
    RET((uint32_t)whole_file(name, NULL, NULL), 1);
}

static void a_file_read(void) {                          /* (name, dest): dest NULL makes a block */
    const char *name = ASTR(0);
    void *dest = APTR(1);
    hle_vfs_music_info_t info;
    memset(&info, 0, sizeof info);
    if (name && hle_vfs_lookup_music(name, &info) && info.url[0]) {
        mp3_stub_t *st = (mp3_stub_t *)(dest ? dest : hle_alloc(MP3_STUB_SIZE));
        if (st) fill_mp3_stub(st, &info);
        RETP(st, 2);
    }
    void *p = NULL;
    whole_file(name, dest, &p);
    RETP(p, 2);
}

enum { IN_BITRATE = 1, IN_RATE, IN_WIDTH, IN_CHANNELS, OUT_BITRATE, OUT_RATE, OUT_WIDTH, OUT_CHANNELS, POSITION,
       PERCENT, MIN_BLOCK, RAW_RATE, RAW_WIDTH, RAW_CHANNELS, REQ_BITRATE, REQ_RATE, REQ_WIDTH, REQ_CHANNELS, LAYER, NATTR };
static const char *const k_attr[NATTR] = { "", "Input bit rate", "Input sample rate", "Input sample width", "Input channels",
    "Output bit rate", "Output sample rate", "Output sample width", "Output channels", "Position", "Percent done",
    "Minimum input block size", "Raw source sample rate", "Raw source sample width", "Raw source channels",
    "Requested bit rate", "Requested sample rate", "Requested sample width", "Requested channels", "Layer" };

typedef struct {
    uint32_t user, fetch, total;
    int32_t pref[NATTR];
    int id;
    web_music_t *slot;
    uint32_t real_size, dur_ms, rate, channels, bitrate;
    uint64_t pcm_bytes_out;
    uint32_t last_pos_ms, last_move_ms;
    int bound, sentinel_sent, saw_playing;
    uint8_t *fetch_buf;
} asi_t;

static uint32_t out_rate(const asi_t *s) { return s->pref[REQ_RATE] > 0 ? (uint32_t)s->pref[REQ_RATE] : (s->rate ? s->rate : 44100u); }
static uint32_t out_channels(const asi_t *s) {
    return (s->pref[REQ_CHANNELS] == 1 || s->pref[REQ_CHANNELS] == 2) ? (uint32_t)s->pref[REQ_CHANNELS] : (s->channels ? s->channels : 2u);
}

static void s_open(void) {                               /* (user, fetch_cb, total_size) -> stream */
    uint32_t user = A32(0), fetch = A32(1), total = A32(2);
    uint8_t *fbuf = (uint8_t *)hle_alloc(MP3_STUB_SIZE);
    if (!fbuf) RET(0, 3);
    memset(fbuf, 0, MP3_STUB_SIZE);
    uint32_t args[4] = { user, hle_va(fbuf), total && total < MP3_STUB_SIZE ? total : MP3_STUB_SIZE, 0 };
    int got = fetch ? (int)hle_call_guest(fetch, 4, args) : 0;
    mp3_stub_t stub;
    memcpy(&stub, fbuf, sizeof stub);
    if (got < (int)sizeof(stub.sync) + (int)sizeof(stub.magic) + 24 ||
        stub.sync[0] != 0xFF || stub.sync[1] != 0xFB || stub.sync[2] != 0x90 || stub.sync[3] != 0x00 ||
        memcmp(stub.magic, MP3_STUB_MAGIC, 8) != 0 || !stub.url[0]) {
        fprintf(stderr, "[mss] ASI_stream_open: invalid MP3 stub (got=%d)\n", got);
        hle_free(fbuf);
        RET(0, 3);
    }

    web_music_t *slot = NULL;
    for (int i = 0; i < WEB_MUSIC_SLOTS; i++) {
        if (!g_music_slots[i].used) { slot = &g_music_slots[i]; break; }
    }
    if (!slot) {
        slot = &g_music_slots[0];
        if (slot->id > 0) hle_mss_music_ctl(slot->id, 6, 0);
    }

    int id = ++g_music_seq;
    if (id <= 0) id = g_music_seq = 1;
    slot->used = 1;
    slot->id = id;
    for (int k = 0; k < 4; k++) __atomic_store_n(&slot->st[k], 0u, __ATOMIC_RELEASE);
    strncpy(slot->url, stub.url, sizeof(slot->url) - 1);
    slot->url[sizeof(slot->url) - 1] = '\0';

    asi_t *s = (asi_t *)calloc(1, sizeof *s);
    s->user = user;
    s->fetch = fetch;
    s->total = total ? total : MP3_STUB_SIZE;
    s->id = id;
    s->slot = slot;
    s->real_size = stub.real_size;
    s->dur_ms = stub.duration_ms;
    s->rate = stub.rate ? stub.rate : 44100u;
    s->channels = stub.ch ? stub.ch : 2u;
    s->bitrate = stub.bitrate ? stub.bitrate : 128000u;
    s->last_move_ms = hle_ticks_ms();
    s->fetch_buf = fbuf;

    MAIN_THREAD_ASYNC_EM_ASM({
        if (Module['civ3MusicOpen']) Module['civ3MusicOpen']($0, UTF8ToString($1), $2);
        else HEAPU32[$2 >> 2] = 4;
    }, s->id, slot->url, (uint32_t)(uintptr_t)slot->st);

    fprintf(stderr, "[mss] web music id=%d %s (%u ms, %u Hz, %u ch)\n",
            s->id, slot->url, s->dur_ms, s->rate, s->channels);
    RETP(s, 3);
}

static void s_process(void) {                            /* (stream, buffer, bytes) -> bytes written */
    asi_t *s = (asi_t *)APTR(0);
    uint8_t *out = (uint8_t *)APTR(1);
    uint32_t bytes = A32(2);
    if (!s || !s->slot || !out || !bytes) RET(0, 3);

    uint32_t state = __atomic_load_n(&s->slot->st[0], __ATOMIC_ACQUIRE);
    uint32_t pos_ms = __atomic_load_n(&s->slot->st[1], __ATOMIC_ACQUIRE);
    uint32_t dur_ms = __atomic_load_n(&s->slot->st[2], __ATOMIC_ACQUIRE);
    uint32_t blocked = __atomic_load_n(&s->slot->st[3], __ATOMIC_ACQUIRE);
    if (dur_ms > 0) s->dur_ms = dur_ms;

    uint32_t now = hle_ticks_ms();
    if (pos_ms != s->last_pos_ms) {
        s->last_pos_ms = pos_ms;
        s->last_move_ms = now;
    }
    if (state == WEB_MUS_PLAYING && !s->saw_playing) {
        s->saw_playing = 1;
        s->last_move_ms = now;
    }

    if (state == WEB_MUS_ENDED || state == WEB_MUS_ERROR) RET(0, 3);
    if (state == WEB_MUS_PLAYING && !blocked && s->dur_ms > 0 && now - s->last_move_ms > s->dur_ms + 2000u) {
        RET(0, 3);
    }

    memset(out, 0, bytes);
    if (!s->bound) {
        if (hle_dsound_bind_music(out, s->id)) {
            s->bound = 1;
        } else if (!s->sentinel_sent && bytes >= 8u) {
            uint32_t sig[2] = { 0x43334D50u, (uint32_t)s->id };
            memcpy(out, sig, 8);
            s->sentinel_sent = 1;
        }
    }

    s->pcm_bytes_out += bytes;
    RET(bytes, 3);
}

static void s_seek(void) {                               /* (stream, offset) */
    asi_t *s = (asi_t *)APTR(0);
    int32_t off = (int32_t)A32(1);
    if (s && s->slot) {
        int seek_ms = 0;
        if (off > 0 && s->real_size > 0 && s->dur_ms > 0) {
            seek_ms = (int)((uint64_t)(uint32_t)off * s->dur_ms / s->real_size);
        }
        s->pcm_bytes_out = 0;
        s->last_pos_ms = (uint32_t)seek_ms;
        s->last_move_ms = hle_ticks_ms();
        if (__atomic_load_n(&s->slot->st[0], __ATOMIC_ACQUIRE) == WEB_MUS_ENDED)
            __atomic_store_n(&s->slot->st[0], WEB_MUS_INIT, __ATOMIC_RELEASE);
        hle_mss_music_ctl(s->id, 5, seek_ms);
    }
    RET(0, 2);
}

static void s_attribute(void) {                          /* (stream, attribute id) -> its value */
    asi_t *s = (asi_t *)APTR(0);
    uint32_t a = A32(1), v = 0;
    if (s && s->slot) {
        uint32_t pos_ms = __atomic_load_n(&s->slot->st[1], __ATOMIC_ACQUIRE);
        uint32_t dur_ms = __atomic_load_n(&s->slot->st[2], __ATOMIC_ACQUIRE);
        if (dur_ms > 0) s->dur_ms = dur_ms;
        switch (a) {
            case IN_BITRATE: v = s->bitrate ? s->bitrate : 128000u; break;
            case IN_RATE: v = s->rate ? s->rate : 44100u; break;
            case IN_WIDTH: case OUT_WIDTH: v = 16u; break;
            case IN_CHANNELS: v = s->channels ? s->channels : 2u; break;
            case OUT_BITRATE: v = out_rate(s) * out_channels(s) * 16u; break;
            case OUT_RATE: v = out_rate(s); break;
            case OUT_CHANNELS: v = out_channels(s); break;
            case POSITION:
                v = (s->dur_ms > 0 && s->real_size > 0)
                    ? (uint32_t)((uint64_t)pos_ms * s->real_size / s->dur_ms)
                    : pos_ms;
                break;
            case PERCENT:
                v = s->dur_ms > 0 ? (uint32_t)((uint64_t)pos_ms * 100u / s->dur_ms) : 0u;
                break;
            case MIN_BLOCK: v = 4096u; break;
            default: if (a < NATTR) v = (uint32_t)s->pref[a]; break;
        }
    }
    RET(v, 2);
}

static void s_set_preference(void) {                     /* (stream, preference id, &value) -> previous */
    asi_t *s = (asi_t *)APTR(0);
    uint32_t p = A32(1), prev = 0;
    if (s && p < NATTR && A32(2)) {
        prev = (uint32_t)s->pref[p];
        s->pref[p] = (int32_t)MEM32(A32(2));
    }
    RET(prev, 3);
}

static void s_close(void) {
    asi_t *s = (asi_t *)APTR(0);
    if (s) {
        if (s->slot && s->slot->id == s->id) {
            hle_mss_music_ctl(s->id, 6, 0);
            s->slot->used = 0;
        }
        hle_free(s->fetch_buf);
        free(s);
    }
    RET(0, 1);
}

static void s_error(void) { static char none[] = ""; RETP(none, 0); }

static const win32hle_shim g_asi[] = {
    { "mss:ASI_stream_open", s_open }, { "mss:ASI_stream_process", s_process }, { "mss:ASI_stream_seek", s_seek },
    { "mss:ASI_stream_attribute", s_attribute }, { "mss:ASI_stream_set_preference", s_set_preference },
    { "mss:ASI_stream_close", s_close }, { "mss:ASI_error", s_error }, { 0, 0 } };

#define MP3_PROVIDER 0x4D503301u
static void r_find_file_provider(void) {
    const char *iface = ASTR(0), *name = ASTR(2);
    const char *dot = name ? strrchr(name, '.') : NULL;
    RET(iface && !strcmp(iface, "ASI codec") && dot && !strcasecmp(dot, ".mp3") ? MP3_PROVIDER : 0u, 3);
}
static void r_request_interface(void) {
    static int registered;
    if (!registered) win32hle_register(g_asi), registered = 1;
    uint32_t list = A32(3);
    if (A32(0) != MP3_PROVIDER) RET(1, 4);               /* RIB_NOT_FOUND */
    for (uint32_t i = 0; i < A32(2); i++) {
        uint32_t e = list + 16 * i, type = MEM32(e), token = MEM32(e + 8), v = 0;
        const char *name = (const char *)hle_ptr(MEM32(e + 4));
        if (type == 0) {                                 /* RIB_FUNCTION */
            char full[64];
            snprintf(full, sizeof full, "mss:%s", name);
            v = hle_resolve(full);
        } else {
            for (uint32_t k = 1; k < NATTR; k++) if (!strcmp(name, k_attr[k])) v = k;
        }
        if (!v) fprintf(stderr, "[mss] %s has no \"%s\"\n", ASTR(1), name);
        if (token) MEM32(token) = v;
    }
    RET(0, 4);
}

static int civ3_mmio_open_external(const char *name, uint32_t flags) {
    hle_vfs_music_info_t minfo;
    if ((flags & 0x1003u) || !name) return 0;
    return hle_vfs_lookup_music(name, &minfo) && minfo.url[0] != 0;
}

static int civ3_dsound_ext_probe(void *p1, uint32_t n1) {
    if (!p1 || n1 < 8u) return 0;
    uint32_t sig[2];
    memcpy(sig, p1, 8);
    if (sig[0] == 0x43334D50u && sig[1] > 0u) {          /* "C3MP" sentinel */
        memset(p1, 0, 8);
        return (int)sig[1];
    }
    return 0;
}

void civ3_mss_web_init(void) {
    hle_mmio_open_external = civ3_mmio_open_external;
    hle_dsound_ext_ctl = hle_mss_music_ctl;
    hle_dsound_ext_probe = civ3_dsound_ext_probe;
}

const win32hle_shim win32hle_mss[] = {
    { "_AIL_startup@0", a_startup }, { "_AIL_shutdown@0", a_shutdown },
    { "_AIL_set_redist_directory@4", a_set_redist_directory },
    { "_AIL_mem_alloc_lock@4", a_mem_alloc_lock }, { "_AIL_mem_free_lock@4", a_mem_free_lock },
    { "_AIL_file_size@4", a_file_size }, { "_AIL_file_read@8", a_file_read },
    { "RIB_find_file_provider", r_find_file_provider }, { "RIB_request_interface", r_request_interface },
    { 0, 0 }
};
