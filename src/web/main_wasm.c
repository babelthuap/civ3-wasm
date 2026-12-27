/*
 * Civilization III: Conquests - WebAssembly (Emscripten) host.
 *
 * Clean Emscripten port of src/linux/main.c on pcrecomp's runtime/win32hle:
 * - Guest executable (Civ3Conquests.exe + C3X R28) mapped at 0x00400000..0x01E6C000
 * - Lifted DLLs rebased below HLE_FIXED_END (0x02800000) for wasm32:
 *     jgl.dll   at 0x02200000 (span 0x77000)
 *     sound.dll at 0x02300000 (span 0xBB000)
 * - Host globals/data/stack/heap live at >= 0x02800000 (GLOBAL_BASE).
 * - File I/O is routed through hle_vfs (core.pack + OPFS save overlay).
 * - No execinfo/backtrace, sigaction/sigaltstack, mmap/munmap, or ffmpeg.
 *
 * main() runs on the PROXY_TO_PTHREAD worker thread; the browser main thread
 * invokes civ3_init_vfs() once the pack manifest and save listing are ready.
 */
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>
#include <limits.h>
#include <pthread.h>
#include <sys/stat.h>
#include <emscripten/emscripten.h>
#include <emscripten/html5.h>
#include <emscripten/stack.h>
#include <emscripten/threading.h>

#ifndef HLE_FIXED_END
#define HLE_FIXED_END 0x02800000u
#endif
extern void civ3_mss_web_init(void);
#ifdef CIV3_WITH_C3X
#define TRADENETX_HMODULE 0x027F0000u

extern void civ3_tradenetx_register(void);
extern uint32_t civ3_tradenetx_get_proc(const char *name);
#endif

#ifdef __EMSCRIPTEN__
#include "hle_vfs.h"
#endif

#include "win32hle.h"
#include "pe_loader.h"
#include "host.h"

#define CIV3_IMAGE_BASE 0x00400000u
#define CIV3_GUEST_EXE  "C:\\Conquests\\Civ3Conquests.exe"
#define CIV3_HOST_GAME  "/game"
#define CIV3_HOST_WORK  "/game/work"
#define CIV3_HOST_EXE   "/game/work/Civ3Conquests.exe"
#define CIV3_HOST_CWD   "/game/Conquests"
#define MENU_FLAG_VA    0x00B64E1Eu   /* set while the main menu's modal loop runs */
#define TURN_VA         0x00A74EA4u   /* the turn number, 0 at the menu */

int g_headless;
static unsigned g_watchdog_s;
volatile int g_menu_open;

/* ---- VFS initialization handshake (main thread -> PROXY_TO_PTHREAD) ------ */

static volatile int g_vfs_ready;   /* 0 = waiting, 1 = ready, -1 = error */
static int g_desktop_w = 1280, g_desktop_h = 800;
static int g_skip_intro = 0;
#ifdef CIV3_WITH_C3X
static char *g_c3x_ini = NULL;
static size_t g_c3x_ini_len = 0;
#endif

EMSCRIPTEN_KEEPALIVE void civ3_set_launch_opts(int w, int h, int skip_intro) {
    if (w >= 1024 && w <= 8192 && h >= 768 && h <= 8192) {
        g_desktop_w = w;
        g_desktop_h = h;
    }
    g_skip_intro = skip_intro ? 1 : 0;
    fprintf(stderr, "[launch] opts: %dx%d skip_intro=%d\n", g_desktop_w, g_desktop_h, g_skip_intro);
}

EMSCRIPTEN_KEEPALIVE void civ3_set_c3x_config(const char *ini, size_t len) {
#ifdef CIV3_WITH_C3X
    free(g_c3x_ini);
    g_c3x_ini = NULL;
    g_c3x_ini_len = 0;
    if (ini && len > 0 && len < 1024 * 1024) {
        g_c3x_ini = (char *)malloc(len + 1);
        if (g_c3x_ini) {
            memcpy(g_c3x_ini, ini, len);
            g_c3x_ini[len] = '\0';
            g_c3x_ini_len = len;
        }
    }
    fprintf(stderr, "[c3x] custom config staged: %zu bytes\n", g_c3x_ini_len);
#else
    (void)ini;
    (void)len;
#endif
}

EMSCRIPTEN_KEEPALIVE int civ3_init_vfs(const char *manifest, size_t mlen,
                                       const char *saves, size_t slen) {
    int rc = hle_vfs_init(manifest, mlen, saves, slen);
    fprintf(stderr, "[vfs] civ3_init_vfs -> %d (manifest=%zu bytes, saves=%zu bytes)\n",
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

/* Lightweight stub: src/linux/script.c is not compiled in the WebAssembly build. */
static void script_set_window(uint32_t hwnd) {
    (void)hwnd;
}

/* ---- the screen: what jgl's window DCs draw into ------------------------- */

static uint32_t *g_screen;
static int g_screen_w, g_screen_h;

static void screen_mode(int w, int h) {
    if (w <= 0 || h <= 0) return;
    if (w == g_screen_w && h == g_screen_h) return;
    uint32_t *px = (uint32_t *)calloc((size_t)w * (size_t)h, 4);
    if (!px) hle_fatal("out of memory for %dx%d screen buffer", w, h);
    uint32_t *old = g_screen;
    hle_gdi_window_surface((uint8_t *)px, w, h, w * 4, 32);
    hle_set_screen_size(w, h);
    g_screen = px;
    g_screen_w = w;
    g_screen_h = h;
    free(old);
    fprintf(stderr, "[screen] %dx%d\n", w, h);
}

/* Per mille of sampled pixels changed since the last snapshot. */
int screen_changed(int snapshot) {
    static uint32_t snap[4096];
    if (!g_screen) return -1;
    int changed = 0;
    for (int i = 0; i < 4096; i++) {
        uint32_t v = g_screen[(size_t)(i * 7919u) % ((size_t)g_screen_w * (size_t)g_screen_h)];
        if (snapshot) snap[i] = v;
        else changed += snap[i] != v;
    }
    return changed * 1000 / 4096;
}

/* jgl looks the mode it wants up in this list, then sets it. Every mode is
 * offered at 16 and 32 bpp, and setting one only resizes the screen: blits
 * convert from jgl's DIBs to it. */
static const int k_modes[][2] = {
    { 640, 480 }, { 800, 600 }, { 1024, 768 }, { 1152, 864 },
    { 1280, 800 }, { 1280, 960 }, { 1280, 1024 }, { 1366, 768 },
    { 1440, 900 }, { 1600, 900 }, { 1600, 1200 }, { 1920, 1080 },
    { 1920, 1200 },
};
static int desktop_mode_in_list(void) {
    int count = (int)(sizeof k_modes / sizeof *k_modes);
    for (int i = 0; i < count; i++) {
        if (k_modes[i][0] == g_desktop_w && k_modes[i][1] == g_desktop_h) return 1;
    }
    return 0;
}
static void put_mode(uint32_t dm, int w, int h, int bpp) {
    MEM32(dm + 40) = 0x001C0000u | 0x00400000u;   /* DM_BITSPERPEL | DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY */
    MEM32(dm + 104) = (uint32_t)bpp;
    MEM32(dm + 108) = (uint32_t)w;
    MEM32(dm + 112) = (uint32_t)h;
    MEM32(dm + 120) = 60;
}
static void c_EnumDisplaySettingsA(void) {             /* (device, mode, DEVMODEA*) */
    int32_t n = (int32_t)A32(1);
    uint32_t dm = A32(2);
    int base_count = (int)(sizeof k_modes / sizeof *k_modes);
    int extra = desktop_mode_in_list() ? 0 : 1;
    int count = base_count + extra;
    if (n == -2) { put_mode(dm, g_desktop_w, g_desktop_h, 32); RET(1, 3); }   /* ENUM_REGISTRY_SETTINGS */
    if (n < 0) { put_mode(dm, g_screen_w, g_screen_h, 32); RET(1, 3); }       /* ENUM_CURRENT_SETTINGS */
    if (n >= 2 * count) RET(0, 3);
    int idx = n / 2;
    if (idx < base_count) put_mode(dm, k_modes[idx][0], k_modes[idx][1], n & 1 ? 32 : 16);
    else put_mode(dm, g_desktop_w, g_desktop_h, n & 1 ? 32 : 16);
    RET(1, 3);
}
static void c_ChangeDisplaySettingsA(void) {           /* (DEVMODEA*, flags) */
    uint32_t dm = A32(0);
    if (dm) {
        fprintf(stderr, "[screen] ChangeDisplaySettingsA %ux%u %u bpp\n",
                MEM32(dm + 108), MEM32(dm + 112), MEM32(dm + 104));
        screen_mode((int)MEM32(dm + 108), (int)MEM32(dm + 112));
    } else {
        fprintf(stderr, "[screen] ChangeDisplaySettingsA(NULL) -> restore %dx%d\n",
                g_desktop_w, g_desktop_h);
        screen_mode(g_desktop_w, g_desktop_h);
    }
    RET(0, 2);                                         /* DISP_CHANGE_SUCCESSFUL */
}
static void c_UnregisterClassA(void) { RET(1, 2); }

/* ---- the lifted DLLs (rebased below HLE_FIXED_END for wasm32) ----------- */

static struct {
    const char *name;
    uint32_t base, span;
    char file[PATH_MAX];
    int loaded;
} g_dll[] = {
    { "jgl.dll",   0x02200000u, 0x77000u, "", 0 },
    { "sound.dll", 0x02300000u, 0xBB000u, "", 0 },
};
#define NDLL (int)(sizeof g_dll / sizeof *g_dll)

static recomp_func_t hle_fn(const win32hle_shim *t, const char *name) {
    for (; t->name; t++) if (!strcmp(t->name, name)) return t->fn;
    return NULL;
}
static recomp_func_t g_hle_LoadLibraryA, g_hle_GetProcAddress, g_hle_CreateWindowExA;

static int lifted_dll(const char *name) {
    const char *b = strrchr(name, '\\');
    b = b ? b + 1 : name;
    for (int i = 0; i < NDLL; i++) if (!strcasecmp(b, g_dll[i].name)) return i;
    return -1;
}
static int dll_of_base(uint32_t h) {
    for (int i = 0; i < NDLL; i++) if (g_dll[i].loaded && g_dll[i].base == h) return i;
    return -1;
}

static void c_LoadLibraryA(void) {
    const char *name = ASTR(0);
#ifdef CIV3_WITH_C3X
    if (name) {
        const char *b = strrchr(name, '\\');
        b = b ? b + 1 : name;
        const char *f = strrchr(b, '/');
        b = f ? f + 1 : b;
        if (!strcasecmp(b, "TradeNetX.dll")) {
            fprintf(stderr, "[load] TradeNetX.dll (native wasm HLE)\n");
            RET(TRADENETX_HMODULE, 1);
        }
    }
#endif
    int i = name ? lifted_dll(name) : -1;
    if (i < 0) { g_hle_LoadLibraryA(); return; }
    if (!g_dll[i].loaded) {
        pe_image img;
        if (recomp_pe_map(g_dll[i].file, &img) != 0 || img.base != g_dll[i].base)
            hle_fatal("cannot map %s at 0x%08X", g_dll[i].file, g_dll[i].base);
        char guest[64];
        snprintf(guest, sizeof guest, "C:\\Conquests\\%s", g_dll[i].name);
        hle_module_add(guest, img.base, img.resource_rva, img.resource_size, 0);
        int unresolved = recomp_pe_bind(&img, hle_resolve_or_stub);
        g_dll[i].loaded = 1;
        uint32_t args[3] = { img.base, 1, 0 };          /* DLL_PROCESS_ATTACH */
        uint32_t ok = hle_call_guest(img.entry, 3, args);
        fprintf(stderr, "[load] %s at 0x%08X, %d imports not implemented, DllMain -> %u\n",
                name, img.base, unresolved, ok);
    }
    RET(g_dll[i].base, 1);
}

/* A lifted DLL's export, by name or ordinal, from its export directory. */
static uint32_t export_of(uint32_t base, uint32_t which) {
    uint32_t rva = MEM32(base + MEM32(base + 0x3C) + 0x78);
    if (!rva) return 0;
    uint32_t ed = base + rva, nfun = MEM32(ed + 20), nnames = MEM32(ed + 24);
    uint32_t funcs = base + MEM32(ed + 28), names = base + MEM32(ed + 32), ords = base + MEM32(ed + 36);
    uint32_t idx = which - MEM32(ed + 16);
    if (which >= 0x10000u) {
        idx = ~0u;
        for (uint32_t k = 0; k < nnames; k++)
            if (!strcmp((const char *)(uintptr_t)(base + MEM32(names + 4 * k)), (const char *)(uintptr_t)which)) {
                idx = MEM16(ords + 2 * k);
                break;
            }
    }
    return idx < nfun ? base + MEM32(funcs + 4 * idx) : 0;
}
static void c_GetProcAddress(void) {
#ifdef CIV3_WITH_C3X
    if (A32(0) == TRADENETX_HMODULE) {
        const char *sym = A32(1) >= 0x10000u ? ASTR(1) : NULL;
        uint32_t va = sym ? civ3_tradenetx_get_proc(sym) : 0;
        if (!va) hle_set_last_error(127);               /* ERROR_PROC_NOT_FOUND */
        RET(va, 2);
    }
#endif
    if (dll_of_base(A32(0)) < 0) { g_hle_GetProcAddress(); return; }
    uint32_t va = export_of(A32(0), A32(1));
    if (!va) hle_set_last_error(127);                   /* ERROR_PROC_NOT_FOUND */
    RET(va, 2);
}

/* As on Windows/Linux: the game unloads jgl in WinMain and a static destructor
 * still reads an object jgl allocated, so nothing is unloaded. */
static void c_FreeLibrary(void) { RET(1, 1); }

/* jgl's window is the game's; sound.dll makes a hidden one of its own. */
static void c_CreateWindowExA(void) {
    uint32_t parent = A32(8), from = g_cur_func;
    uint32_t style = A32(3);
    if (g_headless) MEM32(g_esp + 4 + 4 * 3) = style & ~0x10000000u;   /* WS_VISIBLE */
    g_hle_CreateWindowExA();
    fprintf(stderr, "[window] CreateWindowExA style 0x%08X from sub_%08X -> 0x%08X\n",
            style, from, g_eax);
    if (g_eax && !parent && from >= g_dll[0].base && from < g_dll[0].base + g_dll[0].span)
        script_set_window(g_eax);
}

/* ---- Steam, IFC23 (force-feedback mouse), OpenGL overlay stubs ------------- */
#define CDECL0(fn)      static void fn(void) { RET(0, 0); }
#define STDCALL(fn, n)  static void fn(void) { RET(0, n); }
CDECL0(c_cdecl0)
STDCALL(c_ret0_0, 0) STDCALL(c_ret0_1, 1) STDCALL(c_ret0_2, 2)
STDCALL(c_ret0_3, 3) STDCALL(c_ret0_4, 4) STDCALL(c_ret0_12, 12)
static void c_ImmProject_ctor(void) { RET(g_ecx, 0); }

static void c_MessageBoxA(void) {
    uint32_t buttons = A32(3) & 0xF;
    uint32_t answer = buttons == 4 || buttons == 3 ? (g_headless ? 7u : 6u) : 1u;
    fprintf(stderr, "[messagebox] %s: %s -> %u\n",
            ASTR(2) ? ASTR(2) : "", ASTR(1) ? ASTR(1) : "", answer);
    RET(answer, 4);
}

static void c_wine_get_version(void) {
    static uint32_t ver_va;
    if (!ver_va) ver_va = hle_guest_strdup("9.0");
    RET(ver_va, 0);
}

static const win32hle_shim g_civ3_shims[] = {
    { "LoadLibraryA", c_LoadLibraryA }, { "GetProcAddress", c_GetProcAddress }, { "FreeLibrary", c_FreeLibrary },
    { "wine_get_version", c_wine_get_version },
    { "CreateWindowExA", c_CreateWindowExA }, { "MessageBoxA", c_MessageBoxA },
    { "EnumDisplaySettingsA", c_EnumDisplaySettingsA }, { "ChangeDisplaySettingsA", c_ChangeDisplaySettingsA },
    { "UnregisterClassA", c_UnregisterClassA },
    { "SteamAPI_Init", c_cdecl0 }, { "SteamAPI_RestartAppIfNecessary", c_cdecl0 }, { "SteamAPI_Shutdown", c_cdecl0 },
    { "SteamAPI_RunCallbacks", c_cdecl0 }, { "SteamAPI_RegisterCallback", c_cdecl0 },
    { "SteamAPI_UnregisterCallback", c_cdecl0 }, { "SteamAPI_RegisterCallResult", c_cdecl0 },
    { "SteamAPI_UnregisterCallResult", c_cdecl0 }, { "SteamFriends", c_cdecl0 }, { "SteamNetworking", c_cdecl0 },
    { "SteamMatchmaking", c_cdecl0 }, { "SteamUser", c_cdecl0 }, { "SteamController", c_cdecl0 },
    { "??0CImmProject@@QAE@XZ", c_ImmProject_ctor }, { "??1CImmProject@@QAE@XZ", c_cdecl0 },
    { "?CreateDevice@CImmDevice@@SAPAV1@PAUHINSTANCE__@@PAUHWND__@@@Z", c_cdecl0 },
    { "?OpenFile@CImmProject@@QAEHPBDPAVCImmDevice@@@Z", c_ret0_2 },
    { "?Start@CImmProject@@QAEHPBDKKPAVCImmDevice@@@Z", c_ret0_4 },
    { "?Stop@CImmProject@@QAEHPBD@Z", c_ret0_1 },
    { "?CreateEffect@CImmProject@@QAEPAVCImmCompoundEffect@@PBDPAVCImmDevice@@K@Z", c_ret0_3 },
    { "wglCreateContext", c_ret0_1 }, { "wglDeleteContext", c_ret0_1 }, { "wglMakeCurrent", c_ret0_2 },
    { "ChoosePixelFormat", c_ret0_2 }, { "SetPixelFormat", c_ret0_3 },
    { "glMatrixMode", c_ret0_1 }, { "glBlendFunc", c_ret0_2 }, { "glOrtho", c_ret0_12 }, { "glLoadIdentity", c_ret0_0 },
    { "glDisable", c_ret0_1 }, { "glEnable", c_ret0_1 }, { "glLineStipple", c_ret0_2 }, { "glLineWidth", c_ret0_1 },
    { "glColor4f", c_ret0_4 }, { "glBegin", c_ret0_1 }, { "glVertex2i", c_ret0_2 }, { "glEnd", c_ret0_0 }, { "glFlush", c_ret0_0 },
    { "glHint", c_ret0_2 },
    { 0, 0 }
};

/* ---- diagnostics, lift hooks, milestones --------------------------------- */

static void report(const char *why) {
    fprintf(stderr, "\n=== %s ===\n  in lifted sub_%08X, last import %s\n",
            why, g_cur_func, g_cur_import ? g_cur_import : "(none)");
    fprintf(stderr, "  eax=%08X ecx=%08X edx=%08X ebx=%08X esp=%08X ebp=%08X esi=%08X edi=%08X\n",
            g_eax, g_ecx, g_edx, g_ebx, g_esp, g_ebp, g_esi, g_edi);
    fprintf(stderr, "last indirect calls (newest first):\n");
    for (int i = 1, shown = 0; shown < 24 && i <= ICALL_TRACE_SIZE && i <= (int)g_icall_trace_idx; i++) {
        uint32_t k = (g_icall_trace_idx - i) & (ICALL_TRACE_SIZE - 1);
        const char *nm = hle_name(g_icall_trace[k]);
        if (g_icall_from[k] >= g_dll[1].base && g_icall_from[k] < g_dll[1].base + g_dll[1].span)
            continue;   /* sound.dll's thread, always busy */
        shown++;
        fprintf(stderr, "  0x%08X  from 0x%08X  %s\n", g_icall_trace[k], g_icall_from[k], nm ? nm : "");
    }
}

void recomp_not_lifted(uint32_t va) {
    char why[64];
    snprintf(why, sizeof why, "not-lifted sub_%08X", va);
    report(why);
    hle_exit(2);
}

static void *watchdog(void *unused) {
    (void)unused;
    sleep(g_watchdog_s);
    fprintf(stderr, "\n[watchdog] %u s: in sub_%08X, last import %s, %u indirect calls\n",
            g_watchdog_s, g_cur_func, g_cur_import ? g_cur_import : "(none)", g_icall_count);
    fprintf(stderr, "[game] turn %u\n", MEM32(TURN_VA));
    hle_exit(4);
    return NULL;
}

static void *milestones(void *unused) {
    (void)unused;
    int prev_menu = -1;
    uint32_t prev_turn = 0;
    for (;;) {
        int m = MEM8(MENU_FLAG_VA) ? 1 : 0;
        if (m != prev_menu) {
            int was = prev_menu;
            prev_menu = m;
            g_menu_open = m;
            if (m) fprintf(stderr, "[game] main menu open\n");
            else if (was == 1) fprintf(stderr, "[game] main menu closed: a menu choice was taken\n");
        }
        uint32_t t = MEM32(TURN_VA);
        if (t != prev_turn) {
            prev_turn = t;
            fprintf(stderr, "[game] turn %u\n", t);
        }
        usleep(100000);
    }
    return NULL;
}

static void start_thread(void *(*fn)(void *)) {
    pthread_t t;
    if (pthread_create(&t, NULL, fn, NULL) == 0) {
        pthread_detach(t);
    }
}

/* ---- memory layout assertions -------------------------------------------- */

static int check_memory_layout(void) {
    uintptr_t sp_base = emscripten_stack_get_base();
    uintptr_t sp_end  = emscripten_stack_get_end();
    fprintf(stderr, "[check] stack base=0x%08X end=0x%08X &g_eax=0x%08X\n",
            (unsigned)sp_base, (unsigned)sp_end, (unsigned)(uintptr_t)&g_eax);
    if (!(sp_base <= 0x00400000u || sp_end >= HLE_FIXED_END)) {
        fprintf(stderr, "[FATAL] stack [0x%08X..0x%08X) overlaps guest range [0x00400000, 0x%08X)\n",
                (unsigned)sp_end, (unsigned)sp_base, (unsigned)HLE_FIXED_END);
        return -1;
    }
    if ((uintptr_t)&g_eax < HLE_FIXED_END) {
        fprintf(stderr, "[FATAL] &g_eax (0x%08X) < 0x%08X\n",
                (unsigned)(uintptr_t)&g_eax, (unsigned)HLE_FIXED_END);
        return -1;
    }
    void *malloc_probe = malloc(64);
    fprintf(stderr, "[check] malloc_probe=0x%08X\n", (unsigned)(uintptr_t)malloc_probe);
    if (!malloc_probe || (uintptr_t)malloc_probe < HLE_FIXED_END) {
        fprintf(stderr, "[FATAL] malloc_probe (0x%08X) < 0x%08X\n",
                (unsigned)(uintptr_t)malloc_probe, (unsigned)HLE_FIXED_END);
        free(malloc_probe);
        return -1;
    }
    free(malloc_probe);
    return 0;
}

/* Update [Conquests] KeepRes=1, remove Video Mode=, and set PlayIntro=0/1 while
 * preserving every other key/section in conquests.ini. */
static int ini_key_is(const char *line, const char *key) {
    while (*line == ' ' || *line == '\t') line++;
    size_t kl = strlen(key);
    if (strncasecmp(line, key, kl) != 0) return 0;
    const char *p = line + kl;
    while (*p == ' ' || *p == '\t') p++;
    return *p == '=';
}

static const char *ini_value_of(const char *line) {
    const char *eq = strchr(line, '=');
    if (!eq) return "";
    eq++;
    while (*eq == ' ' || *eq == '\t') eq++;
    return eq;
}

static int ini_val_equals(const char *line, const char *expected) {
    const char *v = ini_value_of(line);
    size_t n = strlen(v);
    while (n > 0 && (v[n - 1] == ' ' || v[n - 1] == '\t')) n--;
    return strlen(expected) == n && strncasecmp(v, expected, n) == 0;
}

static void apply_launch_ini_opts(const char *path) {
    /* Suede's "Chad Settings For Civ 3" (X1M4Piblfg0) Preferences bitmask with
     * all 5 unit animations left ON (0x385AA80F | 0x4F0 = 0x385AACFF) and
     * ScrollSpeed=2 (Fast). Audio sliders stay at Civ3 default 127 (100%). */
    static const char k_vanilla_prefs[] = "00000001100110001010011111111110";
    static const char k_suede_prefs[]   = "00111000010110101010110011111111";

    char *in = NULL;
    size_t in_len = 0;
    FILE *rf = fopen(path, "rb");
    if (rf) {
        if (fseek(rf, 0, SEEK_END) == 0) {
            long sz = ftell(rf);
            if (sz > 0 && sz < 1024 * 1024) {
                rewind(rf);
                in = (char *)malloc((size_t)sz + 1);
                if (in) {
                    in_len = fread(in, 1, (size_t)sz, rf);
                    in[in_len] = '\0';
                }
            }
        }
        fclose(rf);
    }

    /* Pass 1: inspect existing [Conquests] preference state so we only apply
     * Suede's defaults once (or replace untouched vanilla defaults) and never
     * clobber user-customized preferences. */
    int saw_prefs_ver = 0, saw_prefs = 0, prefs_is_vanilla = 0;
    int saw_scroll = 0, scroll_is_default = 0;
    {
        int in_conquests = 0;
        char *p = in;
        while (p && *p) {
            char *eol = p;
            while (*eol && *eol != '\n' && *eol != '\r') eol++;
            size_t ll = (size_t)(eol - p);
            char *next = eol;
            if (*next == '\r') next++;
            if (*next == '\n') next++;

            char line[1024];
            if (ll >= sizeof line) ll = sizeof line - 1;
            memcpy(line, p, ll);
            line[ll] = '\0';

            const char *trim = line;
            while (*trim == ' ' || *trim == '\t') trim++;
            if (*trim == '[') {
                const char *rb = strchr(trim, ']');
                in_conquests = (rb && (size_t)(rb - (trim + 1)) == 9 &&
                                strncasecmp(trim + 1, "Conquests", 9) == 0);
            } else if (in_conquests) {
                if (ini_key_is(line, "WasmPrefsVersion")) {
                    saw_prefs_ver = 1;
                } else if (ini_key_is(line, "Preferences")) {
                    saw_prefs = 1;
                    if (ini_val_equals(line, k_vanilla_prefs)) prefs_is_vanilla = 1;
                } else if (ini_key_is(line, "ScrollSpeed")) {
                    saw_scroll = 1;
                    if (ini_val_equals(line, "1")) scroll_is_default = 1;
                }
            }
            p = next;
        }
    }
    int migrate_prefs = (!saw_prefs_ver && (!saw_prefs || prefs_is_vanilla));
    int migrate_scroll = (migrate_prefs && (!saw_scroll || scroll_is_default));

    size_t out_cap = in_len + 512;
    char *out = (char *)malloc(out_cap);
    if (!out) { free(in); return; }
    size_t out_len = 0;
    int in_conquests = 0, saw_conquests = 0, wrote_keys = 0;
    int wrote_prefs = 0, wrote_scroll = 0, wrote_prefs_ver = 0;

    char *p = in;
    while (p && *p) {
        char *eol = p;
        while (*eol && *eol != '\n' && *eol != '\r') eol++;
        size_t ll = (size_t)(eol - p);
        char *next = eol;
        if (*next == '\r') next++;
        if (*next == '\n') next++;

        char line[1024];
        if (ll >= sizeof line) ll = sizeof line - 1;
        memcpy(line, p, ll);
        line[ll] = '\0';

        const char *trim = line;
        while (*trim == ' ' || *trim == '\t') trim++;
        if (*trim == '[') {
            if (in_conquests) {
                if (!wrote_keys && out_len + 64 < out_cap) {
                    out_len += (size_t)snprintf(out + out_len, out_cap - out_len,
                                                "KeepRes=1\r\nPlayIntro=%d\r\n", g_skip_intro ? 0 : 1);
                    wrote_keys = 1;
                }
                if (!saw_prefs && !wrote_prefs && out_len + 64 < out_cap) {
                    out_len += (size_t)snprintf(out + out_len, out_cap - out_len,
                                                "Preferences=%s\r\n", k_suede_prefs);
                    wrote_prefs = 1;
                }
                if (!saw_scroll && !wrote_scroll && out_len + 32 < out_cap) {
                    out_len += (size_t)snprintf(out + out_len, out_cap - out_len,
                                                "ScrollSpeed=2\r\n");
                    wrote_scroll = 1;
                }
                if (!saw_prefs_ver && !wrote_prefs_ver && out_len + 32 < out_cap) {
                    out_len += (size_t)snprintf(out + out_len, out_cap - out_len,
                                                "WasmPrefsVersion=1\r\n");
                    wrote_prefs_ver = 1;
                }
            }
            const char *rb = strchr(trim, ']');
            if (rb && (size_t)(rb - (trim + 1)) == 9 && strncasecmp(trim + 1, "Conquests", 9) == 0) {
                in_conquests = 1;
                saw_conquests = 1;
            } else {
                in_conquests = 0;
            }
        } else if (in_conquests) {
            if (ini_key_is(line, "KeepRes") || ini_key_is(line, "Video Mode") || ini_key_is(line, "PlayIntro")) {
                p = next;
                continue;
            }
            if (migrate_prefs && ini_key_is(line, "Preferences") && ini_val_equals(line, k_vanilla_prefs)) {
                if (out_len + 64 < out_cap) {
                    out_len += (size_t)snprintf(out + out_len, out_cap - out_len,
                                                "Preferences=%s\r\n", k_suede_prefs);
                }
                wrote_prefs = 1;
                p = next;
                continue;
            }
            if (migrate_scroll && ini_key_is(line, "ScrollSpeed") && ini_val_equals(line, "1")) {
                if (out_len + 32 < out_cap) {
                    out_len += (size_t)snprintf(out + out_len, out_cap - out_len,
                                                "ScrollSpeed=2\r\n");
                }
                wrote_scroll = 1;
                p = next;
                continue;
            }
        }

        if (out_len + ll + 128 < out_cap) {
            memcpy(out + out_len, p, ll);
            out_len += ll;
            out[out_len++] = '\r';
            out[out_len++] = '\n';
        }
        p = next;
    }

    if (in_conquests) {
        if (!wrote_keys && out_len + 64 < out_cap) {
            out_len += (size_t)snprintf(out + out_len, out_cap - out_len,
                                        "KeepRes=1\r\nPlayIntro=%d\r\n", g_skip_intro ? 0 : 1);
            wrote_keys = 1;
        }
        if (!saw_prefs && !wrote_prefs && out_len + 64 < out_cap) {
            out_len += (size_t)snprintf(out + out_len, out_cap - out_len,
                                        "Preferences=%s\r\n", k_suede_prefs);
            wrote_prefs = 1;
        }
        if (!saw_scroll && !wrote_scroll && out_len + 32 < out_cap) {
            out_len += (size_t)snprintf(out + out_len, out_cap - out_len,
                                        "ScrollSpeed=2\r\n");
            wrote_scroll = 1;
        }
        if (!saw_prefs_ver && !wrote_prefs_ver && out_len + 32 < out_cap) {
            out_len += (size_t)snprintf(out + out_len, out_cap - out_len,
                                        "WasmPrefsVersion=1\r\n");
            wrote_prefs_ver = 1;
        }
    }
    if (!saw_conquests && out_len + 192 < out_cap) {
        if (out_len > 0 && out[out_len - 1] != '\n') { out[out_len++] = '\r'; out[out_len++] = '\n'; }
        out_len += (size_t)snprintf(out + out_len, out_cap - out_len,
                                    "[Conquests]\r\nKeepRes=1\r\nPlayIntro=%d\r\nPreferences=%s\r\nScrollSpeed=2\r\nWasmPrefsVersion=1\r\n",
                                    g_skip_intro ? 0 : 1, k_suede_prefs);
    }

    FILE *wf = fopen(path, "wb");
    if (wf) {
        fwrite(out, 1, out_len, wf);
        fclose(wf);
        fprintf(stderr, "[launch] updated %s (KeepRes=1, PlayIntro=%d, no Video Mode, suede_prefs=%d, scroll_fast=%d)\n",
                path, g_skip_intro ? 0 : 1, wrote_prefs || !saw_conquests, wrote_scroll || !saw_conquests);
    } else {
        fprintf(stderr, "[launch] warning: could not write %s\n", path);
    }
    free(in);
    free(out);
}

/* ---- entry point --------------------------------------------------------- */

static void on_alloc_fail(const char *what, uint32_t n) {
    int nres = 0;
    uint32_t rbytes = 0;
    hle_vm_stats(&nres, &rbytes);
    fprintf(stderr, "[FATAL-OOM] guest alloc failed: %s (%u bytes) res_count=%d res_bytes=%u sub_%08X import=%s\n",
            what ? what : "?", n, nres, rbytes, g_cur_func, g_cur_import ? g_cur_import : "(none)");
}

static void remove_html5_listeners_on_main(void) {
    emscripten_html5_remove_all_event_listeners();
}

static void on_hle_exit(int code) {
    (void)code;
    if (emscripten_is_main_runtime_thread()) {
        emscripten_html5_remove_all_event_listeners();
    } else {
        emscripten_sync_run_in_main_runtime_thread(EM_FUNC_SIG_V, remove_html5_listeners_on_main);
    }
}

int main(int argc, char **argv) {
    const char *exe = CIV3_HOST_EXE;
    const char *work = CIV3_HOST_WORK;
    setvbuf(stderr, NULL, _IONBF, 0);
    hle_on_alloc_fail = on_alloc_fail;
    hle_on_exit = on_hle_exit;

    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--headless")) g_headless = 1;
        else if (!strcmp(argv[i], "--mute")) hle_dsound_set_master(0.0f);
        else if (!strcmp(argv[i], "--trace")) win32hle_trace = 1;
        else if (!strcmp(argv[i], "--exe") && i + 1 < argc) exe = argv[++i];
        else if (!strcmp(argv[i], "--work") && i + 1 < argc) work = argv[++i];
        else if (!strcmp(argv[i], "--watchdog") && i + 1 < argc) g_watchdog_s = (unsigned)strtoul(argv[++i], NULL, 0);
    }

    if (check_memory_layout() != 0) {
        return 1;
    }

    fprintf(stderr, "[vfs] waiting for civ3_init_vfs()...\n");
    while (__atomic_load_n(&g_vfs_ready, __ATOMIC_ACQUIRE) == 0) {
        usleep(10000);
    }
    if (__atomic_load_n(&g_vfs_ready, __ATOMIC_ACQUIRE) < 0) {
        fprintf(stderr, "[FATAL] civ3_init_vfs() failed\n");
        return 1;
    }

    hle_set_drive('C', CIV3_HOST_GAME);
    hle_path_fast_resolve = hle_vfs_resolve_host_path;
    {
        struct stat st;
        hle_set_exe_path(stat("/opfs/save", &st) == 0 ? "/opfs/save/civ3" : "/save/civ3");
    }
    civ3_mss_web_init();
    for (int i = 0; i < NDLL; i++) {
        snprintf(g_dll[i].file, sizeof g_dll[i].file, "%s/%s", work, g_dll[i].name);
        if (access(g_dll[i].file, R_OK) != 0) {
            fprintf(stderr, "[FATAL] missing %s\n", g_dll[i].file);
            return 1;
        }
    }

    g_hle_LoadLibraryA = hle_fn(win32hle_module, "LoadLibraryA");
    g_hle_GetProcAddress = hle_fn(win32hle_module, "GetProcAddress");
    g_hle_CreateWindowExA = hle_fn(win32hle_user32, "CreateWindowExA");
    win32hle_register(g_civ3_shims);   /* first: the game's own answers win */
#ifdef CIV3_WITH_C3X
    civ3_tradenetx_register();
#endif
    recomp_host_init();
    fprintf(stderr, "Civilization III: Conquests recomp host (WebAssembly)\n"
                    "  lifted functions in dispatch: %u\n", recomp_dispatch_count);

    pe_image img;
    if (recomp_pe_map(exe, &img) != 0 || img.base != CIV3_IMAGE_BASE) {
        fprintf(stderr, "[FATAL] cannot map %s at 0x%08X\n", exe, CIV3_IMAGE_BASE);
        return 1;
    }
    hle_module_add(CIV3_GUEST_EXE, img.base, img.resource_rva, img.resource_size, 1);
    int unresolved = recomp_pe_bind(&img, hle_resolve_or_stub);
    fprintf(stderr, "  mapped %s: 0x%08X-0x%08X, %d imports not implemented yet\n",
            exe, img.base, img.base + img.span, unresolved);
    hle_set_command_line("\"" CIV3_GUEST_EXE "\"");

    if (chdir(CIV3_HOST_CWD) != 0) {
        fprintf(stderr, "[FATAL] cannot chdir to %s\n", CIV3_HOST_CWD);
        return 1;
    }

    apply_launch_ini_opts(CIV3_HOST_CWD "/conquests.ini");
#ifdef CIV3_WITH_C3X
    {
        /* Always write a non-empty custom.c3x_config.ini (avoid 0-byte UTF-8 convert issue). */
        const char *c3x_dir = CIV3_HOST_CWD "/C3X";
        const char *c3x_cfg_path = CIV3_HOST_CWD "/C3X/custom.c3x_config.ini";
        static const char k_default_cfg[] = "; custom C3X config (default)\r\n";
        mkdir(c3x_dir, 0755);
        FILE *cf = fopen(c3x_cfg_path, "wb");
        if (cf) {
            if (g_c3x_ini && g_c3x_ini_len > 0) {
                fwrite(g_c3x_ini, 1, g_c3x_ini_len, cf);
            } else {
                fwrite(k_default_cfg, 1, sizeof(k_default_cfg) - 1, cf);
            }
            fclose(cf);
            fprintf(stderr, "[c3x] wrote %s (%zu bytes)\n", c3x_cfg_path,
                    g_c3x_ini_len > 0 ? g_c3x_ini_len : sizeof(k_default_cfg) - 1);
        } else {
            fprintf(stderr, "[c3x] warning: could not write %s\n", c3x_cfg_path);
        }
    }
#endif
    screen_mode(g_desktop_w, g_desktop_h);
    hle_screen_cursor_hook = hle_cursor_shown;
    if (hle_screen_open("Civilization III: Conquests", 0, g_headless) != 0) {
        fprintf(stderr, "[FATAL] hle_screen_open failed\n");
        return 1;
    }

    start_thread(milestones);
    if (g_watchdog_s) start_thread(watchdog);

    fprintf(stderr, "  entering 0x%08X (headless=%d)\n\n", img.entry, g_headless);
    uint32_t rc = hle_call_guest(img.entry, 0, NULL);
    fprintf(stderr, "\nentry returned eax=%08X\n", rc);
    hle_exit((int)rc);
    return 0;
}
