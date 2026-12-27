/*
 * harness_main.c - M0b WebAssembly self-test harness.
 *
 * Verifies in ~5 seconds without compiling lifted game code:
 *   1. Stack / GLOBAL_BASE / malloc layout assertions (guest range free)
 *   2. VFS handshake (civ3_init_vfs / civ3_notify_save_change)
 *   3. Reading first 64 bytes of /game/work/Civ3Conquests.exe (MZ magic)
 *   4. Reading /game/Conquests/LSANS.TTF (exact size 59468)
 *   5. Write / read back / rename / delete in /opfs/save/
 *   6. Opening a 640x480 32-bit window surface, drawing dark blue background
 *      + crisp white LSANS.TTF text via SDL_ttf, and calling hle_screen_present()
 *
 * Emits [HARNESS PASS] on full success or [HARNESS FAIL] with details.
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <unistd.h>
#include <fcntl.h>
#include <pthread.h>
#include <sys/stat.h>
#include <emscripten/emscripten.h>
#include <emscripten/stack.h>
#include <SDL.h>
#include <SDL_ttf.h>

#ifdef __EMSCRIPTEN__
#include "hle_vfs.h"
#endif

#include "win32hle.h"

/* Empty dispatch table so host_lite.c links cleanly without lifted chunks. */
const recomp_dispatch_entry_t recomp_dispatch_table[] = { { 0, 0 } };
const uint32_t recomp_dispatch_count = 0;

void recomp_not_lifted(uint32_t va) {
    fprintf(stderr, "[harness] not-lifted 0x%08X\n", va);
    hle_exit(2);
}

/* ---- VFS initialization handshake (identical exports to main_wasm.c) ----- */

static volatile int g_vfs_ready;

EMSCRIPTEN_KEEPALIVE int civ3_init_vfs(const char *manifest, size_t mlen,
                                       const char *saves, size_t slen) {
    int rc = hle_vfs_init(manifest, mlen, saves, slen);
    fprintf(stderr, "[harness][vfs] civ3_init_vfs -> %d (manifest=%zu, saves=%zu)\n",
            rc, mlen, slen);
    __atomic_store_n(&g_vfs_ready, rc == 0 ? 1 : -1, __ATOMIC_RELEASE);
    return rc;
}

EMSCRIPTEN_KEEPALIVE void civ3_notify_save_change(const char *rel, uint32_t size,
                                                  int deleted) {
    if (__atomic_load_n(&g_vfs_ready, __ATOMIC_ACQUIRE) > 0) {
        hle_vfs_overlay_notify(rel, size, deleted);
    }
}

EMSCRIPTEN_KEEPALIVE void civ3_set_launch_opts(int w, int h, int skip_intro) {
    (void)w;
    (void)h;
    (void)skip_intro;
}

EMSCRIPTEN_KEEPALIVE void civ3_set_c3x_config(const char *ini, size_t len) {
    (void)ini;
    (void)len;
}

/* ---- checks -------------------------------------------------------------- */

static int check_memory_layout(void) {
    uintptr_t sp_base = emscripten_stack_get_base();
    uintptr_t sp_end  = emscripten_stack_get_end();
    fprintf(stderr, "[harness] stack base=0x%08X end=0x%08X &g_eax=0x%08X\n",
            (unsigned)sp_base, (unsigned)sp_end, (unsigned)(uintptr_t)&g_eax);
    if (!(sp_base <= 0x00400000u || sp_end >= 0x01000000u)) {
        fprintf(stderr, "[harness] FAIL: stack overlaps [0x00400000, 0x01000000)\n");
        return -1;
    }
    if ((uintptr_t)&g_eax < 0x01000000u) {
        fprintf(stderr, "[harness] FAIL: &g_eax (0x%08X) < 0x01000000\n",
                (unsigned)(uintptr_t)&g_eax);
        return -1;
    }
    void *malloc_probe = malloc(64);
    fprintf(stderr, "[harness] malloc_probe=0x%08X\n", (unsigned)(uintptr_t)malloc_probe);
    if (!malloc_probe || (uintptr_t)malloc_probe < 0x01000000u) {
        fprintf(stderr, "[harness] FAIL: malloc_probe (0x%08X) < 0x01000000\n",
                (unsigned)(uintptr_t)malloc_probe);
        free(malloc_probe);
        return -1;
    }
    free(malloc_probe);
    fprintf(stderr, "[harness] OK: memory layout assertions passed\n");
    return 0;
}

static int test_exe_header(void) {
    const char *path = "/game/work/Civ3Conquests.exe";
    FILE *f = fopen(path, "rb");
    if (!f) {
        fprintf(stderr, "[harness] FAIL: cannot open %s (errno=%d)\n", path, errno);
        return -1;
    }
    uint8_t hdr[64];
    size_t got = fread(hdr, 1, sizeof hdr, f);
    fclose(f);
    if (got != sizeof hdr) {
        fprintf(stderr, "[harness] FAIL: short read on %s (%zu/64)\n", path, got);
        return -1;
    }
    if (hdr[0] != 'M' || hdr[1] != 'Z') {
        fprintf(stderr, "[harness] FAIL: bad magic in %s: %02X %02X\n", path, hdr[0], hdr[1]);
        return -1;
    }
    uint32_t pe_off = (uint32_t)hdr[0x3C] | ((uint32_t)hdr[0x3D] << 8) |
                      ((uint32_t)hdr[0x3E] << 16) | ((uint32_t)hdr[0x3F] << 24);
    fprintf(stderr, "[harness] OK: %s MZ header valid (e_lfanew=0x%X)\n", path, pe_off);
    return 0;
}

static uint8_t *test_lsans_ttf(size_t *out_len) {
    const char *path = "/game/Conquests/LSANS.TTF";
    const size_t expected = 59468;
    struct stat st;
    if (stat(path, &st) != 0) {
        fprintf(stderr, "[harness] FAIL: stat(%s) failed (errno=%d)\n", path, errno);
        return NULL;
    }
    if ((size_t)st.st_size != expected) {
        fprintf(stderr, "[harness] FAIL: %s size %lld != %zu\n",
                path, (long long)st.st_size, expected);
        return NULL;
    }
    FILE *f = fopen(path, "rb");
    if (!f) {
        fprintf(stderr, "[harness] FAIL: fopen(%s) failed (errno=%d)\n", path, errno);
        return NULL;
    }
    uint8_t *buf = (uint8_t *)malloc(expected);
    if (!buf) {
        fclose(f);
        fprintf(stderr, "[harness] FAIL: OOM allocating %zu bytes for LSANS.TTF\n", expected);
        return NULL;
    }
    size_t got = fread(buf, 1, expected, f);
    fclose(f);
    if (got != expected) {
        fprintf(stderr, "[harness] FAIL: short read on %s (%zu/%zu)\n", path, got, expected);
        free(buf);
        return NULL;
    }
    *out_len = got;
    fprintf(stderr, "[harness] OK: %s read (%zu bytes)\n", path, got);
    return buf;
}

static int test_opfs_roundtrip(void) {
    const char *p1 = "/opfs/save/_harness_test.tmp";
    const char *p2 = "/opfs/save/_harness_test2.tmp";
    static const char payload[] = "Civ3WasmHarnessRoundTrip_2026!";
    const size_t plen = sizeof payload - 1;

    mkdir("/opfs", 0755);
    mkdir("/opfs/save", 0755);
    unlink(p1);
    unlink(p2);

    FILE *f = fopen(p1, "wb");
    if (!f) {
        fprintf(stderr, "[harness] FAIL: fopen(%s, wb) errno=%d\n", p1, errno);
        return -1;
    }
    if (fwrite(payload, 1, plen, f) != plen) {
        fprintf(stderr, "[harness] FAIL: fwrite(%s) failed\n", p1);
        fclose(f);
        return -1;
    }
    fclose(f);

    char buf[64];
    memset(buf, 0, sizeof buf);
    f = fopen(p1, "rb");
    if (!f) {
        fprintf(stderr, "[harness] FAIL: fopen(%s, rb) errno=%d\n", p1, errno);
        return -1;
    }
    size_t got = fread(buf, 1, plen, f);
    fclose(f);
    if (got != plen || memcmp(buf, payload, plen) != 0) {
        fprintf(stderr, "[harness] FAIL: readback mismatch on %s (got=%zu)\n", p1, got);
        return -1;
    }

    if (rename(p1, p2) != 0) {
        fprintf(stderr, "[harness] FAIL: rename(%s -> %s) errno=%d\n", p1, p2, errno);
        return -1;
    }
    struct stat st;
    if (stat(p2, &st) != 0 || (size_t)st.st_size != plen) {
        fprintf(stderr, "[harness] FAIL: stat(%s) after rename failed\n", p2);
        return -1;
    }
    if (unlink(p2) != 0) {
        fprintf(stderr, "[harness] FAIL: unlink(%s) errno=%d\n", p2, errno);
        return -1;
    }
    if (stat(p2, &st) == 0) {
        fprintf(stderr, "[harness] FAIL: %s still exists after unlink\n", p2);
        return -1;
    }
    fprintf(stderr, "[harness] OK: OPFS write/read/rename/delete round-trip passed\n");
    return 0;
}

static void *guest_thread_worker(void *arg) {
    (void)arg;
    mach_enter();
    uint32_t m = hle_scratch_mark();
    uint32_t p = hle_scratch(1024);
    if (p) memset(hle_ptr(p), 0x5A, 1024);
    hle_scratch_release(m);
    mach_leave();
    return NULL;
}

static int test_thread_stack_cleanup(void) {
    int nres0 = 0, nres1 = 0;
    uint32_t bytes0 = 0, bytes1 = 0;
    hle_vm_stats(&nres0, &bytes0);

    for (int i = 0; i < 32; i++) {
        pthread_t t;
        if (pthread_create(&t, NULL, guest_thread_worker, NULL) != 0) {
            fprintf(stderr, "[harness] FAIL: pthread_create failed at iter %d\n", i);
            return -1;
        }
        pthread_join(t, NULL);
    }

    hle_vm_stats(&nres1, &bytes1);
    if (nres1 != nres0 || bytes1 != bytes0) {
        fprintf(stderr, "[harness] FAIL: guest thread VM leak across 32 threads: res %d->%d bytes %u->%u\n",
                nres0, nres1, bytes0, bytes1);
        return -1;
    }
    fprintf(stderr, "[harness] OK: 32 guest-thread stack/scratch cleanup cycles leaked 0 bytes (res=%d, bytes=%u)\n",
            nres1, bytes1);
    return 0;
}

static int test_vfs_dup_live_size(void) {
    const char *p = "/opfs/save/_harness_dup.tmp";
    static const char payload[] = "DupLiveSizeCheck_1234567890!";
    const size_t plen = sizeof payload - 1;

    hle_vfs_unlink(p);
    int fd1 = hle_vfs_open(p, O_CREAT | O_TRUNC | O_RDWR, 0644);
    if (fd1 < 0) {
        fprintf(stderr, "[harness] FAIL: hle_vfs_open(%s) errno=%d\n", p, errno);
        return -1;
    }
    int fd2 = hle_vfs_dup(fd1);
    if (fd2 < 0) {
        fprintf(stderr, "[harness] FAIL: hle_vfs_dup errno=%d\n", errno);
        hle_vfs_close(fd1);
        hle_vfs_unlink(p);
        return -1;
    }
    ssize_t wr = hle_vfs_write(fd2, payload, plen);
    if (wr != (ssize_t)plen) {
        fprintf(stderr, "[harness] FAIL: hle_vfs_write(dup) wrote %zd != %zu\n", wr, plen);
        hle_vfs_close(fd2);
        hle_vfs_close(fd1);
        hle_vfs_unlink(p);
        return -1;
    }
    struct stat st;
    int rc_fstat = hle_vfs_fstat(fd1, &st);
    off_t end_off = hle_vfs_lseek(fd1, 0, SEEK_END);
    hle_vfs_close(fd2);
    hle_vfs_close(fd1);
    hle_vfs_unlink(p);

    if (rc_fstat != 0 || (size_t)st.st_size != plen || (size_t)end_off != plen) {
        fprintf(stderr, "[harness] FAIL: hle_vfs_dup stale size (fstat_rc=%d st_size=%lld seek_end=%lld want=%zu)\n",
                rc_fstat, (long long)st.st_size, (long long)end_off, plen);
        return -1;
    }
    fprintf(stderr, "[harness] OK: hle_vfs_dup live size passed (%zu bytes)\n", plen);
    return 0;
}

static void blit_text_to_fb(uint32_t *fb, int fbw, int fbh, SDL_Surface *txt, int dstx, int dsty) {
    if (!txt) return;
    SDL_Surface *rgba = SDL_ConvertSurfaceFormat(txt, SDL_PIXELFORMAT_ARGB8888, 0);
    if (!rgba) return;
    for (int y = 0; y < rgba->h; y++) {
        int dy = dsty + y;
        if (dy < 0 || dy >= fbh) continue;
        const uint32_t *src = (const uint32_t *)((const uint8_t *)rgba->pixels + y * rgba->pitch);
        for (int x = 0; x < rgba->w; x++) {
            int dx = dstx + x;
            if (dx < 0 || dx >= fbw) continue;
            uint32_t sp = src[x];
            uint32_t a = (sp >> 24) & 0xFFu;
            if (!a) continue;
            uint32_t dp = fb[dy * fbw + dx];
            uint32_t sr = (sp >> 16) & 0xFFu, sg = (sp >> 8) & 0xFFu, sb = sp & 0xFFu;
            uint32_t dr = (dp >> 16) & 0xFFu, dg = (dp >> 8) & 0xFFu, db = dp & 0xFFu;
            uint32_t r = (sr * a + dr * (255u - a)) / 255u;
            uint32_t g = (sg * a + dg * (255u - a)) / 255u;
            uint32_t b = (sb * a + db * (255u - a)) / 255u;
            fb[dy * fbw + dx] = 0xFF000000u | (r << 16) | (g << 8) | b;
        }
    }
    SDL_FreeSurface(rgba);
}

static int test_screen_and_font(const uint8_t *font_buf, size_t font_len) {
    const int W = 640, H = 480;
    uint32_t *fb = (uint32_t *)calloc((size_t)W * (size_t)H, 4);
    if (!fb) {
        fprintf(stderr, "[harness] FAIL: OOM for 640x480 framebuffer\n");
        return -1;
    }
    for (int i = 0; i < W * H; i++) fb[i] = 0xFF0F2B52u;   /* dark blue */

    hle_gdi_window_surface((uint8_t *)fb, W, H, W * 4, 32);
    hle_set_screen_size(W, H);
    if (hle_screen_open("Harness", 0, 0) != 0) {
        fprintf(stderr, "[harness] FAIL: hle_screen_open failed\n");
        return -1;
    }

    if (font_buf && font_len > 0) {
        if (TTF_Init() == 0) {
            SDL_RWops *rw = SDL_RWFromConstMem(font_buf, (int)font_len);
            TTF_Font *font = rw ? TTF_OpenFontRW(rw, 1, 24) : NULL;
            if (font) {
                SDL_Color white = { 255, 255, 255, 255 };
                SDL_Surface *line1 = TTF_RenderText_Blended(font, "Civ3 Wasm Harness", white);
                SDL_Surface *line2 = TTF_RenderText_Blended(font, "VFS + OPFS + LSANS.TTF OK", white);
                if (line1) {
                    blit_text_to_fb(fb, W, H, line1, (W - line1->w) / 2, H / 2 - 36);
                    SDL_FreeSurface(line1);
                }
                if (line2) {
                    blit_text_to_fb(fb, W, H, line2, (W - line2->w) / 2, H / 2 + 4);
                    SDL_FreeSurface(line2);
                }
                TTF_CloseFont(font);
                fprintf(stderr, "[harness] OK: rendered LSANS.TTF text onto 640x480 surface\n");
            } else {
                fprintf(stderr, "[harness] WARN: TTF_OpenFontRW failed: %s\n", TTF_GetError());
            }
        } else {
            fprintf(stderr, "[harness] WARN: TTF_Init failed: %s\n", TTF_GetError());
        }
    }

    hle_gdi_window_touched();
    hle_screen_present();
    fprintf(stderr, "[harness] OK: hle_screen_present() called (640x480)\n");
    return 0;
}

int main(int argc, char **argv) {
    (void)argc;
    (void)argv;
    setvbuf(stderr, NULL, _IONBF, 0);
    fprintf(stderr, "[harness] starting M0b self-test...\n");

    int fails = 0;
    if (check_memory_layout() != 0) fails++;

    fprintf(stderr, "[harness] waiting for civ3_init_vfs()...\n");
    while (__atomic_load_n(&g_vfs_ready, __ATOMIC_ACQUIRE) == 0) {
        usleep(10000);
    }
    if (__atomic_load_n(&g_vfs_ready, __ATOMIC_ACQUIRE) < 0) {
        fprintf(stderr, "[harness] FAIL: civ3_init_vfs() returned error\n");
        fprintf(stderr, "[HARNESS FAIL] (vfs init failed)\n");
        return 1;
    }

    hle_set_drive('C', "/game");
    hle_path_fast_resolve = hle_vfs_resolve_host_path;

    if (test_exe_header() != 0) fails++;

    size_t font_len = 0;
    uint8_t *font_buf = test_lsans_ttf(&font_len);
    if (!font_buf) fails++;

    if (test_opfs_roundtrip() != 0) fails++;
    if (test_thread_stack_cleanup() != 0) fails++;
    if (test_vfs_dup_live_size() != 0) fails++;
    if (test_screen_and_font(font_buf, font_len) != 0) fails++;
    free(font_buf);

    if (fails == 0) {
        fprintf(stderr, "[HARNESS PASS]\n");
        return 0;
    }
    fprintf(stderr, "[HARNESS FAIL] (%d check(s) failed)\n", fails);
    return 1;
}
