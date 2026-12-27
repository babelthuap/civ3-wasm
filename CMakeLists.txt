# =============================================================================
# Civilization III: Conquests - static recompilation host (32-bit, MSVC x86)
#
#   py -3 run_lift.py        # -> src/recomp/gen/  (needs work/functions.json)
#   build.cmd                # vcvarsall x86 + CMake + Ninja -> build/civ3.exe
#   build\themovies.exe --run --watchdog 60
# =============================================================================
cmake_minimum_required(VERSION 3.20)
project(civ3 C CXX)

if(NOT CMAKE_SIZEOF_VOID_P EQUAL 4)
  message(FATAL_ERROR "the host must be 32-bit: use build.cmd (vcvarsall x86), or on Linux build-linux.sh")
endif()
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE RelWithDebInfo)
endif()

if(NOT PCRECOMP)
  foreach(_pc_cand
      "${CMAKE_SOURCE_DIR}/../pcrecomp-wasm"
      "${CMAKE_SOURCE_DIR}/work/pcrecomp-wasm"
      "${CMAKE_SOURCE_DIR}/../pcrecomp"
      "${CMAKE_SOURCE_DIR}/../tools")
    if(EXISTS "${_pc_cand}/runtime/win32hle")
      set(PCRECOMP "${_pc_cand}" CACHE PATH "pcrecomp checkout" FORCE)
      break()
    endif()
  endforeach()
endif()
set(PCRECOMP "${CMAKE_SOURCE_DIR}/../tools" CACHE PATH "pcrecomp checkout")
file(GLOB GEN_SOURCES CONFIGURE_DEPENDS "${CMAKE_SOURCE_DIR}/src/recomp/gen/*.c")
if(NOT GEN_SOURCES)
  message(FATAL_ERROR "src/recomp/gen is empty -- run `py -3 run_lift.py` first")
endif()

# ---- WebAssembly (Emscripten): the lifted C + rebased DLLs on runtime/win32hle.
if(EMSCRIPTEN)
  set(CMAKE_C_USE_RESPONSE_FILE_FOR_OBJECTS 1)
  set(CMAKE_C_USE_RESPONSE_FILE_FOR_INCLUDES 1)
  set(CMAKE_C_USE_RESPONSE_FILE_FOR_LIBRARIES 1)
  set(CMAKE_NINJA_FORCE_RESPONSE_FILE 1)
  set(CMAKE_EXECUTABLE_SUFFIX ".js")
  set_property(GLOBAL PROPERTY JOB_POOLS link=1)

  file(GLOB DLL_SOURCES CONFIGURE_DEPENDS
       "${CMAKE_SOURCE_DIR}/src/recomp/gen_jgl/*.c"
       "${CMAKE_SOURCE_DIR}/src/recomp/gen_sound/*.c")
  if(NOT DLL_SOURCES)
    message(FATAL_ERROR "src/recomp/gen_jgl or gen_sound is empty -- run run_lift.py --all --module jgl/sound --wasm-bases")
  endif()
  list(FILTER GEN_SOURCES EXCLUDE REGEX "recomp_(dispatch|part)\\.c$")
  list(FILTER DLL_SOURCES EXCLUDE REGEX "recomp_part\\.c$")

  set(HLE "${PCRECOMP}/runtime/win32hle")
  file(GLOB HLE_SOURCES CONFIGURE_DEPENDS "${HLE}/*.c")
  list(FILTER HLE_SOURCES EXCLUDE REGEX "(_selftest|/bink|/mss)\\.c$")
  set_source_files_properties(${HLE_SOURCES}
      PROPERTIES COMPILE_OPTIONS "-include;${CMAKE_SOURCE_DIR}/src/web/hle_vfs.h")

  file(GLOB WEB_COMMON_SOURCES CONFIGURE_DEPENDS "${CMAKE_SOURCE_DIR}/src/web/*.c")
  list(FILTER WEB_COMMON_SOURCES EXCLUDE REGEX "(main_wasm|harness_main)\\.c$")

  set(GEN_OPT "-O3" CACHE STRING "optimisation for the generated C")
  option(CIV3_ENABLE_C3X "Build with C3X R28 mod and native TradeNetX" ON)
  if(NOT C3X_DIR)
    if(EXISTS "${CMAKE_SOURCE_DIR}/work/c3x")
      set(_default_c3x_dir "${CMAKE_SOURCE_DIR}/work/c3x")
    elseif(EXISTS "${CMAKE_SOURCE_DIR}/../c3x")
      set(_default_c3x_dir "${CMAKE_SOURCE_DIR}/../c3x")
    else()
      set(_default_c3x_dir "${CMAKE_SOURCE_DIR}/work/c3x")
    endif()
    set(C3X_DIR "${_default_c3x_dir}" CACHE PATH "Patched C3X checkout")
  else()
    set(C3X_DIR "${C3X_DIR}" CACHE PATH "Patched C3X checkout")
  endif()
  set(WASM_INCLUDES
      "${CMAKE_SOURCE_DIR}/src/web"
      "${CMAKE_SOURCE_DIR}/src/linux"
      "${HLE}"
      "${PCRECOMP}/runtime/recomp32")
  set(WASM_DEFINES
      RECOMP_RETADDR=0u
      RECOMP_FLAT_MEMORY
      RECOMP_LOCAL_REGS
      RECOMP_RESOLVE_CACHE=16384
      HLE_FIXED_END=0x02800000u
      _FILE_OFFSET_BITS=64)
  set(WASM_COMPILE_OPTIONS
      -pthread
      -mtail-call
      -msimd128
      -flto=thin
      -fwasm-exceptions
      -sSUPPORT_LONGJMP=wasm
      -fno-strict-aliasing
      -fwrapv
      -sUSE_SDL=2
      -sUSE_SDL_TTF=2
      -g0
      -O3)
  set(WASM_LINK_OPTIONS
      -pthread
      -mtail-call
      -msimd128
      -flto=thin
      -Wl,--thinlto-jobs=6
      -fwasm-exceptions
      -sSUPPORT_LONGJMP=wasm
      -sENVIRONMENT=web,worker
      -sMIN_CHROME_VERSION=137
      -sPROXY_TO_PTHREAD=1
      -sPTHREAD_POOL_SIZE=12
      -sPTHREAD_POOL_SIZE_STRICT=2
      -sGLOBAL_BASE=41943040
      -sSTACK_SIZE=262144
      -sDEFAULT_PTHREAD_STACK_SIZE=2097152
      -sINITIAL_MEMORY=536870912
      -sALLOW_MEMORY_GROWTH=0
      -sUSE_SDL=2
      -sUSE_SDL_TTF=2
      -sERROR_ON_UNDEFINED_SYMBOLS=1
      -sALLOW_BLOCKING_ON_MAIN_THREAD=0
      -sEXIT_RUNTIME=0
      -sEXPORTED_FUNCTIONS=_main,_malloc,_free,_civ3_init_vfs,_civ3_notify_save_change,_civ3_set_launch_opts,_civ3_set_c3x_config,_emscripten_html5_remove_all_event_listeners
      -sEXPORTED_RUNTIME_METHODS=UTF8ToString,stringToUTF8,HEAPU8,HEAPU32,HEAP32,lengthBytesUTF8,wasmMemory
      -O3
      -g0
      -sASSERTIONS=0
      -sSTACK_OVERFLOW_CHECK=0)

  # M0b 5-second self-test harness (no lifted game code).
  add_executable(civ3_harness
      src/web/harness_main.c
      ${WEB_COMMON_SOURCES}
      ${HLE_SOURCES})
  target_include_directories(civ3_harness PRIVATE ${WASM_INCLUDES})
  target_compile_definitions(civ3_harness PRIVATE ${WASM_DEFINES})
  target_compile_options(civ3_harness PRIVATE ${WASM_COMPILE_OPTIONS})
  target_link_options(civ3_harness PRIVATE ${WASM_LINK_OPTIONS})
  set_target_properties(civ3_harness PROPERTIES JOB_POOL_LINK link)

  # Full Civ3 Conquests WebAssembly host.
  set(CIV3_WASM_SOURCES
      src/web/main_wasm.c
      src/linux/dispatch.c
      ${WEB_COMMON_SOURCES}
      ${HLE_SOURCES}
      ${GEN_SOURCES}
      ${DLL_SOURCES})
  set(CIV3_WASM_INCLUDES ${WASM_INCLUDES})
  set(CIV3_WASM_DEFINES ${WASM_DEFINES})
  if(CIV3_ENABLE_C3X)
    list(APPEND CIV3_WASM_SOURCES src/web/tradenetx_shim.cpp)
    list(APPEND CIV3_WASM_INCLUDES "${C3X_DIR}/Trade Net X")
    list(APPEND CIV3_WASM_DEFINES CIV3_WITH_C3X=1)
    set_source_files_properties(src/web/tradenetx_shim.cpp
        PROPERTIES COMPILE_OPTIONS "-std=c++17;-O3;-w")
  endif()
  add_executable(civ3_wasm ${CIV3_WASM_SOURCES})
  target_include_directories(civ3_wasm PRIVATE ${CIV3_WASM_INCLUDES})
  target_compile_definitions(civ3_wasm PRIVATE ${CIV3_WASM_DEFINES})
  target_compile_options(civ3_wasm PRIVATE ${WASM_COMPILE_OPTIONS})
  set_source_files_properties(${GEN_SOURCES} ${DLL_SOURCES}
      PROPERTIES COMPILE_OPTIONS "-w;${GEN_OPT}")
  target_link_options(civ3_wasm PRIVATE ${WASM_LINK_OPTIONS})
  set_target_properties(civ3_wasm PROPERTIES JOB_POOL_LINK link)
  return()
endif()

# ---- native Linux: the lifted C on runtime/win32hle (cmake/linux-i386.cmake).
# jgl.dll and sound.dll are lifted too (run_lift.py --module); the table that
# finds all three is src/linux/dispatch.c, not the exe's recomp_dispatch.c.
if(CMAKE_SYSTEM_NAME STREQUAL "Linux")
  file(GLOB DLL_SOURCES CONFIGURE_DEPENDS "${CMAKE_SOURCE_DIR}/src/recomp/gen_jgl/*.c" "${CMAKE_SOURCE_DIR}/src/recomp/gen_sound/*.c")
  if(NOT DLL_SOURCES)
    message(FATAL_ERROR "src/recomp/gen_jgl is empty -- run `run_lift.py --all --module jgl` and `--module sound` (README, Linux)")
  endif()
  list(FILTER GEN_SOURCES EXCLUDE REGEX "recomp_dispatch\.c$")
  find_package(PkgConfig REQUIRED)
  pkg_check_modules(SDL2 REQUIRED IMPORTED_TARGET sdl2)
  pkg_check_modules(SDL2_TTF REQUIRED IMPORTED_TARGET SDL2_ttf)
  pkg_check_modules(FFMPEG REQUIRED IMPORTED_TARGET libavformat libavcodec libavutil libswresample)
  set(HLE ${PCRECOMP}/runtime/win32hle)
  file(GLOB HLE_SOURCES CONFIGURE_DEPENDS "${HLE}/*.c")
  list(FILTER HLE_SOURCES EXCLUDE REGEX "_selftest\.c$")
  add_executable(civ3 src/linux/main.c src/linux/script.c src/linux/dispatch.c ${HLE_SOURCES} ${GEN_SOURCES} ${DLL_SOURCES})
  target_include_directories(civ3 PRIVATE src/linux ${HLE} ${PCRECOMP}/runtime/recomp32)
  # 64-bit file offsets: a 32-bit stat fails with EOVERFLOW on a disk with
  # 64-bit inode numbers (XFS, Btrfs, WSL's /mnt), and the game's files with it.
  target_compile_definitions(civ3 PRIVATE RECOMP_RETADDR=0u RECOMP_FLAT_MEMORY RECOMP_LOCAL_REGS HLE_WITH_FFMPEG)
  set_source_files_properties(src/linux/main.c src/linux/script.c ${HLE_SOURCES} PROPERTIES COMPILE_DEFINITIONS "_FILE_OFFSET_BITS=64")
  set(GEN_OPT "-O2" CACHE STRING "optimisation for the generated C")
  set_source_files_properties(${GEN_SOURCES} ${DLL_SOURCES} PROPERTIES COMPILE_OPTIONS "-w;${GEN_OPT};-fno-strict-aliasing;-fwrapv")
  target_compile_options(civ3 PRIVATE -fno-strict-aliasing -fwrapv)
  target_link_libraries(civ3 PRIVATE PkgConfig::SDL2 PkgConfig::SDL2_TTF PkgConfig::FFMPEG pthread m)
  # Linked at 0x20000000: at the default 0x08048000 the 110 MB of code end
  # near 0x0F000000, and the heap that starts after them (at a random offset)
  # reached 0x10000000, where jgl.dll goes, in some runs.
  target_link_options(civ3 PRIVATE -Wl,-Ttext-segment=0x20000000)
  return()
endif()

if(NOT MSVC)
  message(FATAL_ERROR "runtime/native32 is MSVC x86 inline assembly")
endif()

add_executable(civ3
  src/runtime/host.c
  src/runtime/record.c
  src/runtime/input.c
  src/runtime/oracle.c
  src/runtime/present.c
  ${PCRECOMP}/runtime/native32/native32.c
  ${PCRECOMP}/runtime/recomp32/image_loader.c
  ${PCRECOMP}/runtime/recomp32/recomp_trace.c
  ${GEN_SOURCES}
)
target_include_directories(civ3 PRIVATE
  src/runtime src/recomp/gen ${PCRECOMP}/runtime/native32 ${PCRECOMP}/runtime/recomp32)
# RECOMP_RETADDR=0u: a stack imbalance during bring-up leaks a harmless 0, not
# 0xDEAD0000 into a size argument (forcecommander).
target_compile_definitions(civ3 PRIVATE RECOMP_RETADDR=0u _CRT_SECURE_NO_WARNINGS
                                             RECOMP_FLAT_MEMORY RECOMP_LOCAL_REGS)
# Linked high, so the guest's 0x00400000..0x00CF7000 is free.
target_link_options(civ3 PRIVATE /BASE:0x60000000 /FIXED:NO /DYNAMICBASE:NO
                                      /NXCOMPAT /LARGEADDRESSAWARE /STACK:0x1000000
                                      /MANIFESTUAC:NO)
set(GEN_OPT "/O2" CACHE STRING "optimisation for the generated C")
set_source_files_properties(${GEN_SOURCES} PROPERTIES COMPILE_OPTIONS "/w;${GEN_OPT}")
set_source_files_properties(src/runtime/host.c src/runtime/record.c src/runtime/input.c src/runtime/oracle.c src/runtime/present.c PROPERTIES COMPILE_OPTIONS "/W3")
target_link_libraries(civ3 PRIVATE user32 gdi32 kernel32 d3d11 dxgi dxguid)

option(CIV3_TRACE "record a ring buffer of lifted function entries" OFF)
if(CIV3_TRACE)
  target_compile_definitions(civ3 PRIVATE RECOMP_TRACE=1)
endif()
