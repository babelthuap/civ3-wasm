/*
 * Native WebAssembly HLE wrapper for C3X's TradeNetX.dll.
 *
 * Compiles maxpetul/C3X's TradeNetX.cpp directly into civ3_wasm with em++ -O2
 * and exposes its 8 __stdcall exports as win32hle shims so LoadLibraryA /
 * GetProcAddress("TradeNetX.dll") work natively without loading an x86 DLL.
 */

#define C3X_WASM_HOST 1
#define C3X_WASM_CIV3_HPP_INCLUDED 1

#include <stdint.h>
#include <stddef.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <limits.h>

/* Minimal Win32 compat types for Civ3Conquests.hpp on ILP32 wasm32. */
#ifndef _WINDEF_
typedef struct tagRECT {
    int32_t left, top, right, bottom;
} RECT;
typedef struct tagPOINT {
    int32_t x, y;
} POINT;
typedef const char *LPCSTR;
typedef void *HDC;
typedef void *HBITMAP;
typedef void *HRGN;
typedef void *HGLRC;
typedef struct _RTL_CRITICAL_SECTION {
    void    *DebugInfo;
    int32_t  LockCount;
    int32_t  RecursionCount;
    void    *OwningThread;
    void    *LockSemaphore;
    uint32_t SpinCount;
} RTL_CRITICAL_SECTION;
typedef struct tagBITMAPINFOHEADER {
    uint32_t biSize;
    int32_t  biWidth;
    int32_t  biHeight;
    uint16_t biPlanes;
    uint16_t biBitCount;
    uint32_t biCompression;
    uint32_t biSizeImage;
    int32_t  biXPelsPerMeter;
    int32_t  biYPelsPerMeter;
    uint32_t biClrUsed;
    uint32_t biClrImportant;
} BITMAPINFOHEADER;
typedef struct tagRGBQUAD {
    uint8_t rgbBlue, rgbGreen, rgbRed, rgbReserved;
} RGBQUAD;
typedef struct tagBITMAPINFO {
    BITMAPINFOHEADER bmiHeader;
    RGBQUAD          bmiColors[1];
} BITMAPINFO;
typedef struct _GUID {
    uint32_t Data1;
    uint16_t Data2;
    uint16_t Data3;
    uint8_t  Data4[8];
} GUID;
#endif

/* Strip MSVC calling-convention qualifiers on wasm32. */
#ifndef __thiscall
#define __thiscall
#endif
#ifndef __stdcall
#define __stdcall
#endif
#ifndef __cdecl
#define __cdecl
#endif
#ifndef __fastcall
#define __fastcall
#endif
#ifndef __declspec
#define __declspec(x)
#endif

extern "C" {
#include "win32hle.h"
}

typedef unsigned char byte;

/* Guest dispatch helpers for TradeNetX -> lifted Civ3Conquests.exe calls. */
static inline uint32_t tnx_call_cdecl(uint32_t va, int nargs, const uint32_t *args) {
    return hle_call_guest(va, nargs, args);
}

static inline uint32_t tnx_call_thiscall(uint32_t va, const void *this_ptr,
                                         int nargs = 0, const uint32_t *args = nullptr) {
    uint32_t saved_ecx = g_ecx;
    g_ecx = hle_va(this_ptr);
    uint32_t r = hle_call_guest(va, nargs, args);
    g_ecx = saved_ecx;
    return r;
}

#include "Civ3Conquests.hpp"

/* Compile-time ILP32 layout assertions matching MSVC x86 Civ3Conquests.exe. */
static_assert(sizeof(void *) == 4, "TradeNetX requires ILP32 wasm32");
static_assert(offsetof(Tile, field_6) == 0x06, "Tile::field_6 offset mismatch");
static_assert(offsetof(Tile, field_14) == 0x14, "Tile::field_14 offset mismatch");
static_assert(offsetof(Tile, Body) == 0x2C || sizeof(Tile) > 0x2C, "Tile::Body layout sanity");
static_assert(offsetof(Tile_Body, field_92) == 0x92, "Tile_Body::field_92 offset mismatch");
static_assert(offsetof(Map, field_150) == 0x150, "Map::field_150 offset mismatch");
static_assert(offsetof(Leader, field_24) == 0x24, "Leader::field_24 offset mismatch");
static_assert(offsetof(Leader, field_30) == 0x30, "Leader::field_30 offset mismatch");
static_assert(offsetof(Leader, field_34) == 0x34, "Leader::field_34 offset mismatch");
static_assert(offsetof(Leader, field_38) == 0x38, "Leader::field_38 offset mismatch");
static_assert(offsetof(Unit, field_C) == 0x0C, "Unit::field_C offset mismatch");
static_assert(offsetof(Unit, Body) == 0x1C, "Unit::Body offset mismatch");

/* bin_addrs is defined in TradeNetX.cpp right after its includes; forward-declare it here. */
extern int const * bin_addrs;

/* Replace the 14 bin_addrs[...] function-pointer macros used in TradeNetX.cpp
 * with inline wrappers that invoke lifted guest functions via hle_call_guest(). */
#undef Leader_count_wonders_with_flag
#undef Leader_has_tech
#undef Leader_has_tech_with_flag
#undef Map_get_x_dist
#undef Map_get_y_dist
#undef Map_wrap_horiz
#undef Map_wrap_vert
#undef TileUnits_TileUnitID_to_UnitID
#undef Tile_has_city
#undef Tile_has_colony
#undef city_at
#undef get_combat_occupier
#undef neighbor_index_to_diff
#undef tile_at

static inline int Leader_count_wonders_with_flag(Leader *_this, enum ImprovementTypeWonderFeatures flag, City *only_in_city) {
    uint32_t a[2] = { (uint32_t)flag, hle_va(only_in_city) };
    return (int)tnx_call_thiscall((uint32_t)bin_addrs[231], _this, 2, a);
}
static inline bool Leader_has_tech(Leader *_this, int id) {
    uint32_t a[1] = { (uint32_t)id };
    return (tnx_call_thiscall((uint32_t)bin_addrs[156], _this, 1, a) & 0xFFu) != 0;
}
static inline bool Leader_has_tech_with_flag(Leader *_this, AdvanceTypeFlags flag) {
    uint32_t a[1] = { (uint32_t)flag };
    return (tnx_call_thiscall((uint32_t)bin_addrs[283], _this, 1, a) & 0xFFu) != 0;
}
static inline int Map_get_x_dist(Map *_this, int x1, int x2) {
    uint32_t a[2] = { (uint32_t)x1, (uint32_t)x2 };
    return (int)tnx_call_thiscall((uint32_t)bin_addrs[167], _this, 2, a);
}
static inline int Map_get_y_dist(Map *_this, int y1, int y2) {
    uint32_t a[2] = { (uint32_t)y1, (uint32_t)y2 };
    return (int)tnx_call_thiscall((uint32_t)bin_addrs[168], _this, 2, a);
}
static inline int Map_wrap_horiz(Map *_this, int x) {
    uint32_t a[1] = { (uint32_t)x };
    return (int)tnx_call_thiscall((uint32_t)bin_addrs[241], _this, 1, a);
}
static inline int Map_wrap_vert(Map *_this, int y) {
    uint32_t a[1] = { (uint32_t)y };
    return (int)tnx_call_thiscall((uint32_t)bin_addrs[242], _this, 1, a);
}
static inline int TileUnits_TileUnitID_to_UnitID(TileUnits *_this, int tile_unit_id, int *out_field_0) {
    uint32_t a[2] = { (uint32_t)tile_unit_id, hle_va(out_field_0) };
    return (int)tnx_call_thiscall((uint32_t)bin_addrs[20], _this, 2, a);
}
static inline char Tile_has_city(Tile *_this) {
    return (char)(tnx_call_thiscall((uint32_t)bin_addrs[24], _this) & 0xFFu);
}
static inline bool Tile_has_colony(Tile *_this) {
    return (tnx_call_thiscall((uint32_t)bin_addrs[294], _this) & 0xFFu) != 0;
}
static inline City *city_at(int x, int y) {
    uint32_t a[2] = { (uint32_t)x, (uint32_t)y };
    return (City *)hle_ptr(tnx_call_cdecl((uint32_t)bin_addrs[273], 2, a));
}
static inline int get_combat_occupier(int tile_x, int tile_y, int civ_id, byte ignore_visibility) {
    uint32_t a[4] = { (uint32_t)tile_x, (uint32_t)tile_y, (uint32_t)civ_id, (uint32_t)ignore_visibility };
    return (int)tnx_call_cdecl((uint32_t)bin_addrs[282], 4, a);
}
static inline void neighbor_index_to_diff(int neighbor_index, int *out_x, int *out_y) {
    uint32_t a[3] = { (uint32_t)neighbor_index, hle_va(out_x), hle_va(out_y) };
    tnx_call_cdecl((uint32_t)bin_addrs[64], 3, a);
}
static inline Tile *tile_at(int x, int y) {
    uint32_t a[2] = { (uint32_t)x, (uint32_t)y };
    return (Tile *)hle_ptr(tnx_call_cdecl((uint32_t)bin_addrs[19], 2, a));
}

#include "TradeNetX.cpp"

/* ---- 8 __stdcall win32hle shims matching C3X.h:1844-1850 ----------------- */

static void tnx_shim_set_exe_version(void) {
    set_exe_version((int)A32(0));
    RETV(1);
}
static void tnx_shim_create_tnx_cache(void) {
    static int logged;
    if (!logged) { logged = 1; fprintf(stderr, "[tradenetx] create_tnx_cache called\n"); }
    void *c = create_tnx_cache((Map *)APTR(0));
    RETP(c, 1);
}
static void tnx_shim_destroy_tnx_cache(void) {
    destroy_tnx_cache(APTR(0));
    RETV(1);
}
static void tnx_shim_set_up_before_building_network(void) {
    static int logged;
    if (!logged) { logged = 1; fprintf(stderr, "[tradenetx] set_up_before_building_network called\n"); }
    set_up_before_building_network(APTR(0));
    RETV(1);
}
static void tnx_shim_get_move_cost_for_sea_trade(void) {
    int r = get_move_cost_for_sea_trade(
        (Trade_Net *)APTR(0), APTR(1),
        (int)A32(2), (int)A32(3), (int)A32(4), (int)A32(5),
        (int)A32(6), A32(7), (int)A32(8),
        (Trade_Net_Distance_Info *)APTR(9));
    RET((uint32_t)r, 10);
}
static void tnx_shim_flood_fill_road_network(void) {
    static int logged;
    if (!logged) { logged = 1; fprintf(stderr, "[tradenetx] flood_fill_road_network called\n"); }
    flood_fill_road_network(APTR(0), (int)A32(1), (int)A32(2), (int)A32(3));
    RETV(4);
}
static void tnx_shim_try_drawing_sea_trade_route(void) {
    bool ok = try_drawing_sea_trade_route(
        (Trade_Net *)APTR(0), APTR(1),
        (int)A32(2), (int)A32(3), (int)A32(4), (int)A32(5),
        (int)A32(6), A32(7));
    RET(ok ? 1u : 0u, 8);
}
static void tnx_shim_test(void) {
    int fails = test();
    fprintf(stderr, "[tradenetx] self-test -> %d failures\n", fails);
    RET((uint32_t)fails, 0);
}

static const win32hle_shim g_tnx_shims[] = {
    { "__tnx_set_exe_version",               tnx_shim_set_exe_version },
    { "__tnx_create_tnx_cache",              tnx_shim_create_tnx_cache },
    { "__tnx_destroy_tnx_cache",             tnx_shim_destroy_tnx_cache },
    { "__tnx_set_up_before_building_network", tnx_shim_set_up_before_building_network },
    { "__tnx_get_move_cost_for_sea_trade",   tnx_shim_get_move_cost_for_sea_trade },
    { "__tnx_flood_fill_road_network",       tnx_shim_flood_fill_road_network },
    { "__tnx_try_drawing_sea_trade_route",   tnx_shim_try_drawing_sea_trade_route },
    { "__tnx_test",                          tnx_shim_test },
    { nullptr, nullptr }
};

extern "C" void civ3_tradenetx_register(void) {
    win32hle_register(g_tnx_shims);
}

extern "C" uint32_t civ3_tradenetx_get_proc(const char *name) {
    if (!name) return 0;
    char key[96];
    snprintf(key, sizeof key, "__tnx_%s", name);
    return hle_resolve(key);
}
