/*
 * Civilization III: Conquests - WebAssembly (Emscripten) host.
 *
 * Clean Emscripten port of src/linux/main.c on pcrecomp's runtime/win32hle:
 * - Guest executable (Civ3Conquests.exe) mapped at 0x00400000..0x00CF7000
 * - Lifted DLLs rebased below 0x01000000:
 *     jgl.dll   at 0x00D00000 (span 0x77000)
 *     sound.dll at 0x00D80000 (span 0xBB000)
 * - Host globals/data/stack/heap live at >= 0x01000000 (GLOBAL_BASE).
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
#include <emscripten/emscripten.h>
#include <emscripten/stack.h>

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
    hle_gdi_window_surface((uint8_t *)px, w, h, w * 4, 32);
    hle_set_screen_size(w, h);
    g_screen = px;
    g_screen_w = w;
    g_screen_h = h;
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

/* jgl looks the mode it wants (1024x768 at 16 bpp) up in this list, then
 * sets it. Every mode is offered at 16 and 32 bpp, and setting one only
 * resizes the screen: blits convert from jgl's DIBs to it. */
static const int k_modes[][2] = { { 640, 480 }, { 800, 600 }, { 1024, 768 }, { 1152, 864 },
                                  { 1280, 1024 }, { 1600, 1200 }, { 1920, 1080 } };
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
    int count = (int)(sizeof k_modes / sizeof *k_modes);
    if (n < 0) { put_mode(dm, g_screen_w, g_screen_h, 32); RET(1, 3); }
    if (n >= 2 * count) RET(0, 3);
    put_mode(dm, k_modes[n / 2][0], k_modes[n / 2][1], n & 1 ? 32 : 16);
    RET(1, 3);
}
static void c_ChangeDisplaySettingsA(void) {           /* (DEVMODEA*, flags) */
    uint32_t dm = A32(0);
    if (dm) {
        fprintf(stderr, "[screen] ChangeDisplaySettingsA %ux%u %u bpp\n",
                MEM32(dm + 108), MEM32(dm + 112), MEM32(dm + 104));
        screen_mode((int)MEM32(dm + 108), (int)MEM32(dm + 112));
    }
    RET(0, 2);                                         /* DISP_CHANGE_SUCCESSFUL */
}
static void c_UnregisterClassA(void) { RET(1, 2); }

/* ---- the lifted DLLs (rebased below 0x01000000 for wasm32) --------------- */

static struct {
    const char *name;
    uint32_t base, span;
    char file[PATH_MAX];
    int loaded;
} g_dll[] = {
    { "jgl.dll",   0x00D00000u, 0x77000u, "", 0 },
    { "sound.dll", 0x00D80000u, 0xBB000u, "", 0 },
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

static const win32hle_shim g_civ3_shims[] = {
    { "LoadLibraryA", c_LoadLibraryA }, { "GetProcAddress", c_GetProcAddress }, { "FreeLibrary", c_FreeLibrary },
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
    if (!(sp_base <= 0x00400000u || sp_end >= 0x01000000u)) {
        fprintf(stderr, "[FATAL] stack [0x%08X..0x%08X) overlaps guest range [0x00400000, 0x01000000)\n",
                (unsigned)sp_end, (unsigned)sp_base);
        return -1;
    }
    if ((uintptr_t)&g_eax < 0x01000000u) {
        fprintf(stderr, "[FATAL] &g_eax (0x%08X) < 0x01000000\n", (unsigned)(uintptr_t)&g_eax);
        return -1;
    }
    void *malloc_probe = malloc(64);
    fprintf(stderr, "[check] malloc_probe=0x%08X\n", (unsigned)(uintptr_t)malloc_probe);
    if (!malloc_probe || (uintptr_t)malloc_probe < 0x01000000u) {
        fprintf(stderr, "[FATAL] malloc_probe (0x%08X) < 0x01000000\n",
                (unsigned)(uintptr_t)malloc_probe);
        free(malloc_probe);
        return -1;
    }
    free(malloc_probe);
    return 0;
}

/* ---- entry point --------------------------------------------------------- */

int main(int argc, char **argv) {
    const char *exe = CIV3_HOST_EXE;
    const char *work = CIV3_HOST_WORK;
    setvbuf(stderr, NULL, _IONBF, 0);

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

    screen_mode(1024, 768);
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
