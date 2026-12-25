#!/usr/bin/env python3
"""Civilization III: Conquests lift driver: work/functions.json -> src/recomp/gen/.

Drives pcrecomp's shared `tools/lift/generate.py` + `lift32`, the same shape as
themovies' and forcecommander's run_lift.py:

* **Closure-limited lifting** (`generate.closure`). Lift the call-graph closure
  from the OEP and give every other catalogued function a stub that aborts
  naming itself, so a run says exactly what to lift next instead of compiling
  ~12M instructions before anything has run once.
* **Extents by walking the branches** (`generate.true_extent`), capped by
  reach rather than the catalog's clamp; its docstring has why.

Civ3 was built with RTTI off, so the vtables come from `cpp/vtable_scan.py`
(work/vtable_seeds.json): runs of code pointers in data. A method reached only
through a vtable is called by no CALL, and an unresolved slot answers eax = 0.

    py -3 run_lift.py                      # OEP closure, 3000 functions
    py -3 run_lift.py --max 20000
    py -3 run_lift.py --roots 0x0066B0A9,0x00401040
    py -3 run_lift.py --virtual --max 30000   # plus every vtable method
    py -3 run_lift.py --all
    py -3 run_lift.py --all --module jgl      # game's jgl.dll -> work/, src/recomp/gen_jgl
    py -3 run_lift.py --all --module sound    # sound.dll, rebased -> work/, gen_sound

The DLLs are only needed by the Linux host (src/linux), where nothing can run
their machine code; on Windows native32 loads the real ones.
"""
import argparse
import json
import os
import sys
import time

_HERE = os.path.dirname(os.path.abspath(__file__))
# PCRECOMP picks another toolkit checkout, the same knob CMakeLists.txt has:
# the lifter and the runtime header must come from the same tree.
_TOOLS = os.path.join(os.environ.get('PCRECOMP', os.path.join(_HERE, '..', 'tools')), 'tools')
sys.path.insert(0, os.path.join(_TOOLS, 'lift'))
sys.path.insert(0, os.path.join(_TOOLS, 'pe'))

from capstone import Cs, CS_ARCH_X86, CS_MODE_32          # noqa: E402
from generate import (EXTENT_REACH, closure, find_splits, true_extent,  # noqa: E402
                      linear_disassemble_function, lift_function_linear, write_chunk)
from lift32 import Lifter                                  # noqa: E402
from pe_analyze import analyze_pe, build_iat_map           # noqa: E402

EXE = os.path.join(_HERE, 'work', 'Civ3Conquests.exe')
CATALOG = os.path.join(_HERE, 'work', 'functions.json')
SEEDS = os.path.join(_HERE, 'work', 'vtable_seeds.json')
OUT = os.path.join(_HERE, 'src', 'recomp', 'gen')
STATS = os.path.join(_HERE, 'work', 'lift_stats.json')
# The DLLs the Linux host lifts, and where each is lifted and loaded: jgl at
# its own base, sound.dll moved off it (src/linux/main.c maps work/'s copies).
DLLS = {'jgl': 0x10000000, 'sound': 0x10080000}
WASM_DLLS = {'jgl': 0x02200000, 'sound': 0x02300000}


def copy_dll(module, game_dir=None, bases=None):
    """<game_dir>/Conquests/<module>.dll -> work/, rebased to target base:
    only its HIGHLOW relocations change (pefile's relocate_image also rewrites
    sound.dll's import lookup table, which the loader then cannot read)."""
    import struct
    import pefile
    target_bases = bases or DLLS
    target = target_bases[module]
    root = game_dir or os.path.join(_HERE, 'game')
    src = os.path.join(root, 'Conquests', module + '.dll')
    work_dir = os.path.join(_HERE, 'work')
    os.makedirs(work_dir, exist_ok=True)
    dst = os.path.join(work_dir, module + '.dll')
    pe = pefile.PE(src)
    data = bytearray(open(src, 'rb').read())
    delta = target - pe.OPTIONAL_HEADER.ImageBase
    for blk in getattr(pe, 'DIRECTORY_ENTRY_BASERELOC', []) if delta else []:
        for e in blk.entries:
            assert e.type in (0, 3), 'unexpected reloc type %d at RVA 0x%X in %s' % (e.type, e.rva, module)
            if e.type == 3:
                o = pe.get_offset_from_rva(e.rva)
                assert o is not None and o + 4 <= len(data), 'invalid reloc RVA 0x%X in %s' % (e.rva, module)
                struct.pack_into('<I', data, o, (struct.unpack_from('<I', data, o)[0] + delta) & 0xFFFFFFFF)
    struct.pack_into('<I', data, pe.OPTIONAL_HEADER.get_file_offset() + 28, target)
    open(dst, 'wb').write(data)
    return dst

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--module', default='', help='jgl or sound: lift work/<module>.dll instead')
    ap.add_argument('--wasm-bases', action='store_true',
                    help='rebase lifted DLLs for wasm32 (jgl=0x02200000, sound=0x02300000)')
    ap.add_argument('--game-dir', default='',
                    help='read-only game install root containing Conquests/<dll> (default: ./game)')
    ap.add_argument('--exe', default=EXE)
    ap.add_argument('--catalog', default=CATALOG)
    ap.add_argument('--out', default=OUT)
    ap.add_argument('--roots', default='', help='comma-separated extra root VAs')
    ap.add_argument('--max', type=int, default=3000, help='closure size cap')
    ap.add_argument('--all', action='store_true', help='lift every function')
    ap.add_argument('--virtual', action='store_true',
                    help='root the closure at every vtable method too')
    ap.add_argument('--split', type=int, default=400, help='functions per .c file')
    ap.add_argument('--max-lines', type=int, default=0,
                    help='max accumulated lines per .c chunk (0 = disabled)')
    ap.add_argument('--drive32', action='store_true',
                    help='use pcrecomp drive32.lift_image (alias stubs + jump-table narrowing)')
    ap.add_argument('--c3x', default='',
                    help='path to c3x_lift_meta.json to seed C3X code/inleads and apply dynamic config hooks')
    args = ap.parse_args()
    seeds, stats_path = SEEDS, STATS
    if args.module:
        if args.module not in DLLS:
            sys.exit('--module is one of: ' + ', '.join(DLLS))
        bases = WASM_DLLS if args.wasm_bases else DLLS
        copy_dll(args.module, game_dir=(args.game_dir or None), bases=bases)
        w = lambda f: os.path.join(_HERE, 'work', f % args.module)
        args.exe, args.catalog, seeds, stats_path = (w('%s.dll'), w('%s_functions.json'),
                                                     w('%s_vtable_seeds.json'), w('%s_lift_stats.json'))
        args.out = os.path.join(_HERE, 'src', 'recomp', 'gen_' + args.module)
    if not os.path.exists(args.catalog):
        sys.exit('no catalog at %s -- run disasm32.py first (README, Step by step)' % args.catalog)

    if args.drive32:
        from drive32 import lift_image
        t0 = time.time()
        info = analyze_pe(args.exe)
        entry = info.image_base + info.entry_point_rva
        seed_addrs = [e['address'] for e in json.load(open(seeds))] if os.path.exists(seeds) else []
        if not args.module:
            import struct
            import pefile
            mapped = pefile.PE(args.exe).get_memory_mapped_image()
            base = info.image_base
            md_init = Cs(CS_ARCH_X86, CS_MODE_32)
            init_seeds = set()
            for va in range(0x0069D000, 0x0069D3F0, 4):
                if 0 <= va - base and va - base + 4 <= len(mapped):
                    fn = struct.unpack_from('<I', mapped, va - base)[0]
                    if info.code_start <= fn < info.code_end and fn not in init_seeds:
                        init_seeds.add(fn)
                        off = fn - base
                        for ins in md_init.disasm(mapped[off:off + 64], fn):
                            if ins.mnemonic == 'push' and ins.op_str.startswith('0x'):
                                t = int(ins.op_str, 16)
                                if info.code_start <= t < info.code_end:
                                    init_seeds.add(t)
                            if ins.mnemonic in ('ret', 'jmp'):
                                break
            if init_seeds:
                seed_addrs = sorted(set(seed_addrs) | init_seeds)
                print('[*] CRT _initterm seeds (incl. pushed ctor/dtor): %d (total seeds: %d)' % (len(init_seeds), len(seed_addrs)))
        if not args.module and args.c3x:
            c3x_meta = json.load(open(args.c3x))
            c3x_txt = c3x_meta['c3xtxt_range']
            c3x_txt_lo = int(c3x_txt['va'], 16)
            c3x_txt_hi = c3x_txt_lo + int(c3x_txt['size'], 16)
            etext_candidates = [int(s['va'], 16) for s in c3x_meta['symbols'] if s['name'] == '_etext']
            if etext_candidates:
                c3x_txt_hi = min(c3x_txt_hi, etext_candidates[0])
            code_ranges = [(info.image_base + s.virtual_address, info.image_base + s.va_end)
                           for s in info.sections if s.is_code]
            is_code_va = lambda va: any(lo <= va < hi for lo, hi in code_ranges)
            c3x_seeds = set()
            skip_names = {'_start', '_runmain', '__chkstk', '__alloca', 'alloca'}
            for s in c3x_meta['symbols']:
                va = int(s['va'], 16)
                if c3x_txt_lo <= va < c3x_txt_hi and s['name'] not in skip_names and is_code_va(va):
                    c3x_seeds.add(va)
            inr = c3x_meta['inlead_range']
            in_va = int(inr['va'], 16)
            in_stride = int(inr['stride'])
            in_used = int(inr['used'])
            inlead_ret_seeds = 0
            text_lo, text_hi = 0x00401000, 0x00682000
            for s in info.sections:
                if s.name == '.text':
                    text_lo = info.image_base + s.virtual_address
                    text_hi = info.image_base + s.va_end
                    break
            for i in range(in_used):
                slot_va = in_va + i * in_stride
                if is_code_va(slot_va):
                    c3x_seeds.add(slot_va)
                off = slot_va - base
                if 0 <= off and off + in_stride <= len(mapped):
                    for ins in md_init.disasm(mapped[off:off + in_stride], slot_va):
                        if ins.mnemonic in ('jmp', 'call') and ins.op_str.startswith('0x'):
                            try:
                                t = int(ins.op_str, 16)
                            except ValueError:
                                continue
                            if text_lo <= t < text_hi and t not in c3x_seeds:
                                c3x_seeds.add(t)
                                inlead_ret_seeds += 1
            for k, v in c3x_meta.get('airlocks', {}).items():
                va = int(v, 16)
                if is_code_va(va):
                    c3x_seeds.add(va)
            c3x_seeds = {va for va in c3x_seeds if is_code_va(va)}
            seed_addrs = sorted(set(seed_addrs) | c3x_seeds)
            print('[*] C3X seeds added: %d (.c3xtxt 0x%08X..0x%08X, %d inleads, %d inlead-return .text targets; total seeds: %d)'
                  % (len(c3x_seeds), c3x_txt_lo, c3x_txt_hi, in_used, inlead_ret_seeds, len(seed_addrs)))
        st, entry_addrs = lift_image(args.exe, args.catalog, args.out,
                                     seeds=seed_addrs, split=args.split, precise_carry=True)
        if not args.module and args.c3x:
            hooks_py = os.path.join(_HERE, 'tools', 'c3x_lift_hooks.py')
            if os.path.exists(hooks_py):
                sys.path.insert(0, os.path.join(_HERE, 'tools'))
                import c3x_lift_hooks
                c3x_lift_hooks.apply_hooks(args.out, args.c3x)
            else:
                print('[!] WARNING: %s not found; skipping dynamic C3X hook pass' % hooks_py)
        part_c = os.path.join(args.out, 'recomp_part.c')
        if os.path.exists(part_c):
            os.remove(part_c)
        entries = [(a, 'sub_%08X' % a) for a in sorted(entry_addrs)]
        with open(os.path.join(args.out, 'recomp_funcs.h'), 'w', newline='\n') as f:
            f.write('/* Civ3 - AUTO-GENERATED by run_lift.py (--drive32) */\n#pragma once\n'
                    '#include <stdint.h>\n\n'
                    'void recomp_not_lifted(uint32_t va);\n'
                    '#define RECOMP_NOT_LIFTED(va) recomp_not_lifted(va)\n\n')
            for a, n in entries:
                f.write('void %s(void);\n' % n)
        with open(os.path.join(args.out, 'recomp_dispatch.inc'), 'w', newline='\n') as f:
            for a, n in entries:
                f.write('    { 0x%08Xu, %s },\n' % (a, n))
        if not args.module:
            with open(os.path.join(args.out, 'recomp_dispatch.c'), 'w', newline='\n') as f:
                f.write('/* Civ3 - AUTO-GENERATED by run_lift.py (--drive32) */\n'
                        '#include "recomp_types.h"\n#include "recomp_funcs.h"\n\n'
                        'const recomp_dispatch_entry_t recomp_dispatch_table[] = {\n'
                        '#include "recomp_dispatch.inc"\n'
                        '};\nconst uint32_t recomp_dispatch_count = %d;\n'
                        'const uint32_t civ3_entry_va = 0x%08Xu;\n' % (len(entries), entry))
        lines = sum(sum(1 for _ in open(os.path.join(args.out, fn), encoding='utf-8', errors='replace'))
                    for fn in os.listdir(args.out) if fn.endswith(('.c', '.h', '.inc')))
        stats = {'lifted': st['lifted'], 'alias_stubs': st['alias_stubs'], 'added': st['added'],
                 'stubs': 0, 'errors': st['errors'], 'no_terminator': st['no_terminator'],
                 'catch': st.get('catch', 0), 'setjmp': st.get('setjmp', 0),
                 'files': st['files'], 'lines': lines}
        json.dump(stats, open(stats_path, 'w'), indent=1)
        print('=' * 60)
        print('  [drive32] lifted %d  alias_stubs %d  added %d  errors %d  no_term %d  catch %d  setjmp %d'
              % (stats['lifted'], stats['alias_stubs'], stats['added'], stats['errors'],
                 stats['no_terminator'], stats['catch'], stats['setjmp']))
        print('  %s lines of C in %d files, %.1fs' % (format(lines, ','), stats['files'], time.time() - t0))
        print('=' * 60)
        return

    info = analyze_pe(args.exe)
    iat = build_iat_map(info)
    cs, ce = info.code_start, info.code_end
    print('[*] base=0x%08X code=0x%08X-0x%08X IAT=%d' % (info.image_base, cs, ce, len(iat)))

    cat = json.load(open(args.catalog))
    byaddr = {f['address']: f for f in cat['functions'] if cs <= f['address'] < ce}
    print('[*] catalog: %d functions inside .text' % len(byaddr))

    # Vtable slots. Bound each by the next known entry: a slot landing mid-code
    # handed `ce` makes the extent walk descend the whole of .text.
    want = set()
    if os.path.exists(seeds):
        want = {e['address'] for e in json.load(open(seeds))
                if cs <= e['address'] < ce and e['address'] not in byaddr}
    known = sorted(set(byaddr) | want)
    nxt = {a: (known[i + 1] if i + 1 < len(known) else ce) for i, a in enumerate(known)}
    for a in want:
        byaddr[a] = {'address': a, 'end': min(nxt[a], a + 0x100), 'calls_to': [],
                     'entry_kind': 'start'}
    print('[*] vtable slots not in the catalog: %d injected' % len(want))

    entry = info.image_base + info.entry_point_rva
    roots = [entry] + [int(x, 0) for x in args.roots.split(',') if x.strip()]
    if args.virtual and os.path.exists(seeds):
        roots += sorted(e['address'] for e in json.load(open(seeds)))
    if args.all:
        chosen = set(byaddr)
    else:
        chosen = set(closure(byaddr, roots, args.max))
    print('[*] lifting %d of %d functions (%s)'
          % (len(chosen), len(byaddr), 'all' if args.all else 'closure, cap %d' % args.max))

    md = Cs(CS_ARCH_X86, CS_MODE_32)
    md.detail = True
    text = [s for s in info.sections if s.name == '.text'][0]
    code = open(args.exe, 'rb').read()[text.raw_offset:text.raw_offset + text.raw_size]

    # Known targets become RECOMP_CALL; anything else a decoded `call` names
    # becomes RECOMP_ICALL, which reports at run time instead of failing the build.
    # precise carry: adc/sbb take their carry from the flag state that set it.
    # The default reads a `_cf` that add/sub/cmp never write, which breaks
    # every 64-bit add and subtract (The Movies lost its menu video to it).
    # Off by default in lift32 only because Fury3 leans on the imprecision.
    lifter = Lifter(iat_map=iat, lifted=set(byaddr), precise_carry=True, precise_sbb=True)
    os.makedirs(args.out, exist_ok=True)
    for fn in os.listdir(args.out):                 # a smaller lift must not leave stale chunks
        if fn.startswith('recomp_') and fn.endswith('.c'):
            os.remove(os.path.join(args.out, fn))
    entries, chunk, chunk_lines, idx, errors, dirty = [], [], 0, 0, 0, 0
    ordered = sorted(byaddr)
    starts = {a for a in ordered if byaddr[a].get('entry_kind') != 'alias'}
    t_split = time.time()
    splits = find_splits(md, code, cs, ce, starts)
    starts -= splits          # still dispatchable; just not a wall inside its parent
    print('[*] split entries (the middle of the function before them): %d, %.0fs'
          % (len(splits), time.time() - t_split))
    t0 = time.time()

    def flush(force=False):
        nonlocal chunk, chunk_lines, idx
        if chunk and (force or len(chunk) >= args.split
                      or (args.max_lines > 0 and chunk_lines >= args.max_lines)):
            write_chunk(args.out, idx, chunk)
            idx += 1
            chunk = []
            chunk_lines = 0
            return True
        return False

    def lift_one(addr, name, end, reached):
        nonlocal errors, chunk_lines

        try:
            lo = min(reached) if reached else addr   # a chunk can sit below the entry
            insns, leaders = (linear_disassemble_function(md, code, cs, lo, end, reached=reached)
                              if end > addr else ([], None))
            if leaders is not None:
                leaders.add(addr)
            body = (lift_function_linear(lifter, name, insns, leaders, addr) if insns
                    else 'void %s(void) { }\n' % name)
        except Exception as e:                      # noqa: BLE001 -- counted, not hidden
            body = '/* ERROR %s: %s */\nvoid %s(void) { }\n' % (name, e, name)
            errors += 1
        nlines = body.count('\n')
        if chunk and args.max_lines > 0 and chunk_lines + nlines > args.max_lines:
            flush(force=True)
            print('[*]   %d/%d (%d err)' % (len(entries), len(chosen), errors), flush=True)
        chunk.append((body, addr, name))
        chunk_lines += nlines
        entries.append((addr, name))
        if flush():
            print('[*]   %d/%d (%d err)' % (len(entries), len(chosen), errors), flush=True)

    # A direct branch that leaves a body backward to an address nothing
    # catalogued is a tail call the catalog missed (__mtterm: jmp 0x00AD6FB7)
    # or a jump into shared code in a neighbour (hand-written x87 math:
    # __ffexpm1 jne 0x00AE01F0). A direct call can name one too: the catalog
    # dropped 0x00C10170, called directly, because a false start inside the
    # jump table before it decoded over it. Either way the target has to be dispatchable,
    # or the RECOMP_ITAIL cannot resolve. So each round's outside targets
    # become entries and are lifted in the next round, until none are new.
    todo, added = sorted(chosen), 0
    while todo:
        outside = set()
        for addr in todo:
            name = 'sub_%08X' % addr
            reached, behind, called = set(), set(), set()
            end, clean = true_extent(md, code, cs, addr, min(addr + EXTENT_REACH, ce), starts,
                                     reached=reached, behind=behind, called=called)
            outside |= {t for t in behind if t not in reached} | called
            dirty += not clean
            lift_one(addr, name, end, reached)
        todo = sorted(t for t in outside if cs <= t < ce and t not in byaddr)
        for t in todo:
            byaddr[t] = {'address': t, 'end': ce, 'calls_to': [], 'entry_kind': 'start'}
            chosen.add(t)
        added += len(todo)
    print('[*] branch and call targets outside the catalog, added as entries: %d' % added)

    stubs = [a for a in ordered if a not in chosen]
    for a in stubs:
        name = 'sub_%08X' % a
        body = 'void %s(void) { RECOMP_NOT_LIFTED(0x%08Xu); }\n' % (name, a)
        nlines = body.count('\n')
        if chunk and args.max_lines > 0 and chunk_lines + nlines > args.max_lines:
            flush(force=True)
        chunk.append((body, a, name))
        chunk_lines += nlines
        entries.append((a, name))
        flush()
    flush(force=True)

    with open(os.path.join(args.out, 'recomp_funcs.h'), 'w', newline='\n') as f:
        f.write('/* Civ3 - AUTO-GENERATED by run_lift.py */\n#pragma once\n'
                '#include <stdint.h>\n\n'
                'void recomp_not_lifted(uint32_t va);\n'
                '#define RECOMP_NOT_LIFTED(va) recomp_not_lifted(va)\n\n')
        for a, n in entries:
            f.write('void %s(void);\n' % n)
    # The table's rows on their own: the Linux host's table is the exe's rows,
    # then jgl's, then sound's (src/linux/dispatch.c), already in address order.
    with open(os.path.join(args.out, 'recomp_dispatch.inc'), 'w', newline='\n') as f:
        for a, n in sorted(entries):
            f.write('    { 0x%08Xu, %s },\n' % (a, n))
    if not args.module:
        with open(os.path.join(args.out, 'recomp_dispatch.c'), 'w', newline='\n') as f:
            f.write('/* Civ3 - AUTO-GENERATED by run_lift.py */\n'
                    '#include "recomp_types.h"\n#include "recomp_funcs.h"\n\n'
                    'const recomp_dispatch_entry_t recomp_dispatch_table[] = {\n'
                    '#include "recomp_dispatch.inc"\n'
                    '};\nconst uint32_t recomp_dispatch_count = %d;\n'
                    'const uint32_t civ3_entry_va = 0x%08Xu;\n' % (len(entries), entry))

    lines = sum(sum(1 for _ in open(os.path.join(args.out, fn), encoding='utf-8', errors='replace'))
                for fn in os.listdir(args.out))
    stats = {'lifted': len(chosen), 'stubs': len(stubs), 'errors': errors,
             'no_terminator': dirty, 'files': idx, 'lines': lines}
    json.dump(stats, open(stats_path, 'w'), indent=1)
    print('=' * 60)
    print('  lifted %d   not-lifted stubs %d   errors %d   no terminator %d'
          % (len(chosen), len(stubs), errors, dirty))
    print('  %s lines of C in %d files, %.1fs' % (format(lines, ','), idx, time.time() - t0))
    print('=' * 60)


if __name__ == '__main__':
    main()
