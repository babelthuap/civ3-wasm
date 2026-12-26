#!/usr/bin/env python3
"""Apply dynamic C3X runtime config hooks to lifted Civ3Conquests C files.

C3X's apply_machine_code_edits() writes config-dependent bytes, immediates,
and branch opcodes into guest .text linear memory (0x00401000..0x00681E26).
Because WebAssembly cannot execute self-modified x86 code, this script
rewrites every dynamic site in src/recomp/gen/*.c to inspect live guest
memory (MEM8/MEM32) or call the pre-lifted C3X helper functions directly.

Always-on patches and Trade_Net relocation are applied statically in ep.c.
"""
import json
import os
import re
import sys


def _replace_once(text, old, new, name):
    marker = f"/* c3x:{name} */"
    if marker in text:
        return text
    cnt = text.count(old)
    if cnt >= 1:
        if cnt > 1:
            print(f"  [c3x_hooks] {name}: patched {cnt} lifted copies")
        return text.replace(old, new)

    # Fallback for conditional branches that became alias labels (L_XXXXXXXX:),
    # where lift32 emits `recomp_cond_cf(_flag_k, _flag_a, _flag_b, CC_*, _cf)`
    # instead of folding `TEST_*(_flag_a, _flag_b)` / `CMP_*(_flag_a, _flag_b)`.
    m_old = re.fullmatch(
        r"(    if \()((?:TEST|CMP)_[A-Z]+\(_flag_a, _flag_b\))(\) goto (L_[0-9A-Fa-f]{8}); /\* (0x[0-9A-Fa-f]{8}: [^*]+) \*/)",
        old,
    )
    if m_old:
        old_cond = m_old.group(2)
        target_lbl = m_old.group(4)
        addr_comment = m_old.group(5)
        pat_alt = re.compile(
            r"    if \((recomp_cond_cf\(_flag_k, _flag_a, _flag_b, CC_[A-Z]+, _cf\))\) goto "
            + re.escape(target_lbl)
            + r"; /\* "
            + re.escape(addr_comment)
            + r" \*/"
        )
        matches = list(pat_alt.finditer(text))
        if matches:
            if len(matches) > 1:
                print(f"  [c3x_hooks] {name}: patched {len(matches)} lifted copies (recomp_cond_cf)")
            return pat_alt.sub(lambda mm: new.replace(old_cond, mm.group(1)), text)

    # Fallback for memory operands wrapped in RECOMP_INDEX(reg) by newer lift32.py
    # (pcrecomp commit f1ff4a4+).
    if "RECOMP_INDEX(" in text:
        parts = re.split(r"(\b(?:eax|ebx|ecx|edx|esi|edi|ebp)\b)", old)
        if len(parts) > 1:
            pat_ri_str = "".join(
                rf"(?:RECOMP_INDEX\({p}\)|{p})" if p in ("eax", "ebx", "ecx", "edx", "esi", "edi", "ebp") else re.escape(p)
                for p in parts
            )
            pat_ri = re.compile(pat_ri_str)
            matches_ri = list(pat_ri.finditer(text))
            if matches_ri:
                if len(matches_ri) > 1:
                    print(f"  [c3x_hooks] {name}: patched {len(matches_ri)} lifted copies (RECOMP_INDEX)")
                return pat_ri.sub(lambda _mm: new, text)

    raise RuntimeError(
        f"[c3x_hooks] expected >= 1 match for {name}, found 0\n"
        f"  needle: {old[:180]!r}"
    )


def _replace_regex_once(text, pattern, repl, name, flags=0):
    matches = list(re.finditer(pattern, text, flags))
    if len(matches) != 1:
        raise RuntimeError(
            f"[c3x_hooks] expected exactly 1 regex match for {name}, found {len(matches)}\n"
            f"  pattern: {pattern[:180]!r}"
        )
    m = matches[0]
    return text[:m.start()] + repl + text[m.end():]


def _make_site_list():
    # Each entry: (name, filename, transform_fn)
    return [
        # 1. city_center_food_yield -> calc_city_center_base_food (sub_00DE1DE3)
        (
            "CITY_CENTER_FOOD_BASE_LOAD",
            "recomp_0027.c",
            lambda t: _replace_once(
                t,
                "    ecx = MEM32(0x9E9AB4); /* 0x005E68F3: mov ecx, dword ptr [0x9e9ab4] */",
                "    if (MEM8(0x005E68F3u) == 0xE8u) { uint32_t _fk=_flag_k,_fa=_flag_a,_fb=_flag_b,_cf0=_cf,_f=MEM32(esp+0x1Cu),_r=MEM32(esp+0x18u); PUSH32(esp,eax); PUSH32(esp,edx); ecx=_f; edx=_r; RECOMP_CALL(sub_00DE1DE3); ecx=eax; edx=POP32_VAL(esp); eax=POP32_VAL(esp); _flag_k=_fk; _flag_a=_fa; _flag_b=_fb; _cf=_cf0; } else { ecx = MEM32(0x9E9AB4); } /* c3x:CITY_CENTER_FOOD_BASE_LOAD */",
                "CITY_CENTER_FOOD_BASE_LOAD",
            ),
        ),
        # 2. allow_stealth_attack_against_single_unit (byte at 0x005C5458)
        (
            "STEALTH_ATTACK_TARGET_COUNT_CHECK",
            "recomp_0026.c",
            lambda t: _replace_once(
                t,
                "    /* cmp ebx, 1 */ /* 0x005C5456: cmp ebx, 1 */\n"
                "    _flag_a = (uint32_t)(ebx); _flag_b = (uint32_t)(1);",
                "    /* cmp ebx, 1 */ /* 0x005C5456: cmp ebx, 1 */\n"
                "    _flag_a = (uint32_t)(ebx); _flag_b = (uint32_t)MEM8(0x005C5458u); /* c3x:STEALTH_ATTACK_TARGET_COUNT_CHECK */",
                "STEALTH_ATTACK_TARGET_COUNT_CHECK",
            ),
        ),
        # 3. enable_free_buildings_from_small_wonders (8 bytes at 0x005664D4)
        (
            "RECOMPUTE_AUTO_IMPROVS_FILTER",
            "recomp_0021.c",
            lambda t: _replace_once(
                t,
                "    ecx = ecx & 4; /* 0x005664D4: and ecx, 4 */\n"
                "    _cf = 0;\n"
                "    _flag_k = FK_TEST;\n"
                "    /* cmp LO8(ecx), 4 */ /* 0x005664D7: cmp cl, 4 */\n"
                "    _flag_a = (uint32_t)(LO8(ecx)) << 24; _flag_b = (uint32_t)(4) << 24;\n"
                "    _cf = (uint32_t)CMP_B(_flag_a, _flag_b);\n"
                "    _flag_k = FK_NARROW(FK_CMP, 24);\n"
                "    if (CMP_NE(_flag_a, _flag_b)) goto L_005666C1; /* 0x005664DA: jne 0x5666c1 */",
                "    if (MEM8(0x005664D6u) == 12u) { ecx = ecx & 12u; _flag_a = (uint32_t)(LO8(ecx)) << 24; _flag_b = 0; _cf = 0; _flag_k = FK_NARROW(FK_CMP, 24); if (CMP_EQ(_flag_a, _flag_b)) goto L_005666C1; }\n"
                "    else { ecx = ecx & 4u; _flag_a = (uint32_t)(LO8(ecx)) << 24; _flag_b = (uint32_t)(4u) << 24; _cf = (uint32_t)CMP_B(_flag_a, _flag_b); _flag_k = FK_NARROW(FK_CMP, 24); if (CMP_NE(_flag_a, _flag_b)) goto L_005666C1; } /* c3x:RECOMPUTE_AUTO_IMPROVS_FILTER */",
                "RECOMPUTE_AUTO_IMPROVS_FILTER",
            ),
        ),
        # 4. use_offensive_artillery_ai (0x74 -> 0xEB)
        (
            "CHECK_ARTILLERY_IN_CITY",
            "recomp_0005.c",
            lambda t: _replace_once(
                t,
                "    if (TEST_Z(_flag_a, _flag_b)) goto L_004574B0; /* 0x00457458: je 0x4574b0 */",
                "    if (MEM8(0x00457458u) == 0xEBu || TEST_Z(_flag_a, _flag_b)) goto L_004574B0; /* c3x:CHECK_ARTILLERY_IN_CITY */",
                "CHECK_ARTILLERY_IN_CITY",
            ),
        ),
        # 5. remove_unit_limit (0x7C -> 0xEB)
        (
            "UNIT_COUNT_CHECK",
            "recomp_0022.c",
            lambda t: _replace_once(
                t,
                "    if (CMP_L(_flag_a, _flag_b)) goto L_0057593C; /* 0x00575933: jl 0x57593c */",
                "    if (MEM8(0x00575933u) == 0xEBu || CMP_L(_flag_a, _flag_b)) goto L_0057593C; /* c3x:UNIT_COUNT_CHECK */",
                "UNIT_COUNT_CHECK",
            ),
        ),
        # 6. MAX_TRADABLE_UNIT_ID (imm32 at 0x0051A2AC)
        (
            "MAX_TRADABLE_UNIT_ID",
            "recomp_0016.c",
            lambda t: _replace_once(
                t,
                "    /* cmp ecx, 0x2000u */ /* 0x0051A2AA: cmp ecx, 0x2000 */\n"
                "    _flag_a = (uint32_t)(ecx); _flag_b = (uint32_t)(0x2000u);",
                "    /* cmp ecx, 0x2000u */ /* 0x0051A2AA: cmp ecx, 0x2000 */\n"
                "    _flag_a = (uint32_t)(ecx); _flag_b = MEM32(0x0051A2ACu); /* c3x:MAX_TRADABLE_UNIT_ID */",
                "MAX_TRADABLE_UNIT_ID",
            ),
        ),
        # 7. TRADABLE_UNITS_SIZE_TO_CLEAR (imm32 at 0x0050F931)
        (
            "TRADABLE_UNITS_SIZE_TO_CLEAR",
            "recomp_0015.c",
            lambda t: _replace_once(
                t,
                "    /* cmp eax, 0x00018000u */ /* 0x0050F930: cmp eax, 0x18000 */\n"
                "    _flag_a = (uint32_t)(eax); _flag_b = (uint32_t)(0x00018000u);",
                "    /* cmp eax, 0x00018000u */ /* 0x0050F930: cmp eax, 0x18000 */\n"
                "    _flag_a = (uint32_t)(eax); _flag_b = MEM32(0x0050F931u); /* c3x:TRADABLE_UNITS_SIZE_TO_CLEAR */",
                "TRADABLE_UNITS_SIZE_TO_CLEAR",
            ),
        ),
        # 8. remove_fresh_water_growth_bonus (NOP at 0x004B8E0C)
        (
            "FRESH_WATER_GROWTH_BYPASS",
            "recomp_0010.c",
            lambda t: _replace_once(
                t,
                "    if (TEST_NZ(_flag_a, _flag_b)) goto L_004B8E3F; /* 0x004B8E0C: jne 0x4b8e3f */",
                "    if (MEM8(0x004B8E0Cu) != 0x90u && TEST_NZ(_flag_a, _flag_b)) goto L_004B8E3F; /* c3x:FRESH_WATER_GROWTH_BYPASS */",
                "FRESH_WATER_GROWTH_BYPASS",
            ),
        ),
        # 9. allow_multiple_battle_created_units_per_player (NOP at 0x005CE0EA)
        (
            "EXISTING_BATTLE_CREATED_UNIT_CHECK",
            "recomp_0026.c",
            lambda t: _replace_once(
                t,
                "    if (CMP_NE(_flag_a, _flag_b)) goto L_005CE357; /* 0x005CE0EA: jne 0x5ce357 */",
                "    if (MEM8(0x005CE0EAu) != 0x90u && CMP_NE(_flag_a, _flag_b)) goto L_005CE357; /* c3x:EXISTING_BATTLE_CREATED_UNIT_CHECK */",
                "EXISTING_BATTLE_CREATED_UNIT_CHECK",
            ),
        ),
        # 10. expand_civilopedia_unit_stats (0x75 -> 0xEB at 0x004DD953)
        (
            "AIR_UNIT_CHECK_TO_DRAW_PEDIA_STATS",
            "recomp_0012.c",
            lambda t: _replace_once(
                t,
                "    if (CMP_NE(_flag_a, _flag_b)) goto L_004DD967; /* 0x004DD953: jne 0x4dd967 */",
                "    if (MEM8(0x004DD953u) == 0xEBu || CMP_NE(_flag_a, _flag_b)) goto L_004DD967; /* c3x:AIR_UNIT_CHECK_TO_DRAW_PEDIA_STATS */",
                "AIR_UNIT_CHECK_TO_DRAW_PEDIA_STATS",
            ),
        ),
        # 11. remove_era_limit (0x74 -> 0xEB at 0x005A2357)
        (
            "ERA_COUNT_CHECK",
            "recomp_0024.c",
            lambda t: _replace_once(
                t,
                "    if (CMP_EQ(_flag_a, _flag_b)) goto L_005A2383; /* 0x005A2357: je 0x5a2383 */",
                "    if (MEM8(0x005A2357u) == 0xEBu || CMP_EQ(_flag_a, _flag_b)) goto L_005A2383; /* c3x:ERA_COUNT_CHECK */",
                "ERA_COUNT_CHECK",
            ),
        ),
        # 12. patch_science_age_bug (push imm8 at 0x0056C2E3)
        (
            "SCIENCE_AGE_BUG_PATCH",
            "recomp_0021.c",
            lambda t: _replace_once(
                t,
                "    PUSH32(esp, 0); /* 0x0056C2E2: push 0 */",
                "    PUSH32(esp, MEM8(0x0056C2E3u)); /* c3x:SCIENCE_AGE_BUG_PATCH */",
                "SCIENCE_AGE_BUG_PATCH",
            ),
        ),
        # 13. patch_pedia_texture_bug (push 0x2A5/0x2A6 at 0x004D5151)
        (
            "PEDIA_TEXTURE_BUG_PATCH",
            "recomp_0012.c",
            lambda t: _replace_once(
                t,
                "    PUSH32(esp, 0x2A5u); /* 0x004D5150: push 0x2a5 */",
                "    PUSH32(esp, MEM32(0x004D5151u)); /* c3x:PEDIA_TEXTURE_BUG_PATCH */",
                "PEDIA_TEXTURE_BUG_PATCH",
            ),
        ),
        # 14. patch_houseboat_bug (call tile_at_city_or_null sub_00DADBC4 at 0x0045C56F..0x0045C596)
        (
            "HOUSEBOAT_BUG_PATCH",
            "recomp_0005.c",
            lambda t: _replace_regex_once(
                t,
                r"L_0045C56F:\n(.*?RECOMP_CALL\(sub_005E0900\);\n    RECOMP_FLAGS_IN\(\);\n)(?=    edx = MEM32\(eax\); /\* 0x0045C596:)",
                lambda_str := None,  # handled below
                "HOUSEBOAT_BUG_PATCH",
                flags=re.S,
            ),
        ),
        # 15. prevent_autorazing (0F 85 -> 90 E9 at 0x00570385)
        (
            "AUTORAZE_BYPASS",
            "recomp_0021.c",
            lambda t: _replace_once(
                t,
                "    if (TEST_NZ(_flag_a, _flag_b)) goto L_00570628; /* 0x00570385: jne 0x570628 */",
                "    if (MEM8(0x00570385u) == 0x90u || TEST_NZ(_flag_a, _flag_b)) goto L_00570628; /* c3x:AUTORAZE_BYPASS */",
                "AUTORAZE_BYPASS",
            ),
        ),
        # 16. patch_phantom_resource_bug (sub_00DDFDB3 at 0x0058BBE8)
        (
            "INTERCEPT_SET_RESOURCE_BIT",
            "recomp_0023.c",
            lambda t: _replace_once(
                t,
                "    MEM32(eax + 0x9C) = MEM32(eax + 0x9C) | esi; /* 0x0058BBE8: or dword ptr [eax + 0x9c], esi */",
                "    if (MEM8(0x0058BBE8u) == 0xE9u) { uint32_t _fk=_flag_k,_fa=_flag_a,_fb=_flag_b,_cf0=_cf; PUSH32(esp,eax); PUSH32(esp,ecx); PUSH32(esp,edx); PUSH32(esp,ecx); PUSH32(esp,eax); RECOMP_CALL(sub_00DDFDB3); edx=POP32_VAL(esp); ecx=POP32_VAL(esp); eax=POP32_VAL(esp); _flag_k=_fk; _flag_a=_fa; _flag_b=_fb; _cf=_cf0; } else { MEM32(eax + 0x9C) = MEM32(eax + 0x9C) | esi; } /* c3x:INTERCEPT_SET_RESOURCE_BIT */",
                "INTERCEPT_SET_RESOURCE_BIT",
            ),
        ),
        # 17. RESOURCE_TILE_COUNT_MASK (byte at 0x0058B68E inside imm32 at 0x0058B68C)
        (
            "RESOURCE_TILE_COUNT_MASK",
            "recomp_0023.c",
            lambda t: _replace_once(
                t,
                "    ecx = ecx & 0xFFFFu; /* 0x0058B68A: and ecx, 0xffff */",
                "    ecx = ecx & MEM32(0x0058B68Cu); /* c3x:RESOURCE_TILE_COUNT_MASK */",
                "RESOURCE_TILE_COUNT_MASK",
            ),
        ),
        # 18-24. remove_cap_on_turn_limit (ADDR_TURN_METALIMIT_1..7)
        (
            "TURN_METALIMIT_1",
            "recomp_0008.c",
            lambda t: _replace_once(
                t,
                "    PUSH32(esp, 0x3E8u); /* 0x004920E2: push 0x3e8 */",
                "    PUSH32(esp, MEM32(0x004920E3u)); /* c3x:TURN_METALIMIT_1 */",
                "TURN_METALIMIT_1",
            ),
        ),
        (
            "TURN_METALIMIT_2",
            "recomp_0009.c",
            lambda t: _replace_once(
                t,
                "    PUSH32(esp, 0x3E8u); /* 0x004990C9: push 0x3e8 */",
                "    PUSH32(esp, MEM32(0x004990CAu)); /* c3x:TURN_METALIMIT_2 */",
                "TURN_METALIMIT_2",
            ),
        ),
        (
            "TURN_METALIMIT_3",
            "recomp_0020.c",
            lambda t: _replace_once(
                t,
                "    /* cmp eax, 0x3E8u */ /* 0x0055925A: cmp eax, 0x3e8 */\n"
                "    _flag_a = (uint32_t)(eax); _flag_b = (uint32_t)(0x3E8u);",
                "    /* cmp eax, 0x3E8u */ /* 0x0055925A: cmp eax, 0x3e8 */\n"
                "    _flag_a = (uint32_t)(eax); _flag_b = MEM32(0x0055925Bu); /* c3x:TURN_METALIMIT_3 */",
                "TURN_METALIMIT_3",
            ),
        ),
        (
            "TURN_METALIMIT_4",
            "recomp_0020.c",
            lambda t: _replace_once(
                t,
                "    eax = 0x3E8u; /* 0x00559261: mov eax, 0x3e8 */",
                "    eax = MEM32(0x00559262u); /* c3x:TURN_METALIMIT_4 */",
                "TURN_METALIMIT_4",
            ),
        ),
        (
            "TURN_METALIMIT_5",
            "recomp_0023.c",
            lambda t: _replace_once(
                t,
                "    MEM32(esp + 0x20) = 0x3E8u; /* 0x0059100B: mov dword ptr [esp + 0x20], 0x3e8 */",
                "    MEM32(esp + 0x20) = MEM32(0x0059100Fu); /* c3x:TURN_METALIMIT_5 */",
                "TURN_METALIMIT_5",
            ),
        ),
        (
            "TURN_METALIMIT_6",
            "recomp_0023.c",
            lambda t: _replace_once(
                t,
                "    PUSH32(esp, 0x3E8u); /* 0x0058E4E1: push 0x3e8 */",
                "    PUSH32(esp, MEM32(0x0058E4E2u)); /* c3x:TURN_METALIMIT_6 */",
                "TURN_METALIMIT_6",
            ),
        ),
        (
            "TURN_METALIMIT_7",
            "recomp_0008.c",
            lambda t: _replace_once(
                t,
                "    /* cmp edi, 0x3E8u */ /* 0x0049674F: cmp edi, 0x3e8 */\n"
                "    _flag_a = (uint32_t)(edi); _flag_b = (uint32_t)(0x3E8u);",
                "    /* cmp edi, 0x3E8u */ /* 0x0049674F: cmp edi, 0x3e8 */\n"
                "    _flag_a = (uint32_t)(edi); _flag_b = MEM32(0x00496751u); /* c3x:TURN_METALIMIT_7 */",
                "TURN_METALIMIT_7",
            ),
        ),
        # 25-27. enable_city_capture_by_barbarians
        (
            "CAPTURE_CITY_BARB_BRANCH",
            "recomp_0021.c",
            lambda t: _replace_once(
                t,
                "    if (TEST_NZ(_flag_a, _flag_b)) goto L_0056FB93; /* 0x0056F723: jne 0x56fb93 */",
                "    if (MEM8(0x0056F723u) == 0x90u || TEST_NZ(_flag_a, _flag_b)) goto L_0056FB93; /* c3x:CAPTURE_CITY_BARB_BRANCH */",
                "CAPTURE_CITY_BARB_BRANCH",
            ),
        ),
        (
            "PROD_PHASE_BARB_DONE_NO_SPAWN_JUMP",
            "recomp_0021.c",
            lambda t: _replace_once(
                t,
                "    if (CMP_GE(_flag_a, _flag_b)) goto L_0056D337; /* 0x0056C938: jge 0x56d337 */",
                "    if (CMP_GE(_flag_a, _flag_b)) { if (MEM8(0x0056C93Au) == 0x0Cu) goto L_0056C94A; else goto L_0056D337; } /* c3x:PROD_PHASE_BARB_DONE_NO_SPAWN_JUMP */",
                "PROD_PHASE_BARB_DONE_NO_SPAWN_JUMP",
            ),
        ),
        (
            "PROD_PHASE_BARB_DONE_JUMP",
            "recomp_0021.c",
            lambda t: _replace_once(
                t,
                "    goto L_0056D337; /* 0x0056C945: jmp 0x56d337 */",
                "    if (MEM8(0x0056C945u) != 0x90u) goto L_0056D337; /* c3x:PROD_PHASE_BARB_DONE_JUMP */",
                "PROD_PHASE_BARB_DONE_JUMP",
            ),
        ),
        # 28-32. special_zone_of_control_rules
        (
            "SKIP_LAND_UNITS_FOR_SEA_ZOC",
            "recomp_0010.c",
            lambda t: _replace_once(
                t,
                "    if (CMP_NE(_flag_a, _flag_b)) goto L_004AE82A; /* 0x004AE66D: jne 0x4ae82a */",
                "    if (MEM8(0x004AE66Du) == 0xE9u) { PUSHAD(); PUSH32(esp, esp); RECOMP_CALL(sub_00DE156B); RECOMP_FLAGS_IN(); uint32_t _zoc_ok = (eax == 1u); POPAD(); if (!_zoc_ok) goto L_004AE82A; } else if (CMP_NE(_flag_a, _flag_b)) goto L_004AE82A; /* c3x:SKIP_LAND_UNITS_FOR_SEA_ZOC */",
                "SKIP_LAND_UNITS_FOR_SEA_ZOC",
            ),
        ),
        (
            "SKIP_SEA_UNITS_FOR_LAND_ZOC",
            "recomp_0010.c",
            lambda t: _replace_once(
                t,
                "    if (CMP_NE(_flag_a, _flag_b)) goto L_004AEB1F; /* 0x004AE962: jne 0x4aeb1f */",
                "    if (MEM8(0x004AE962u) == 0xE9u) { PUSHAD(); PUSH32(esp, esp); RECOMP_CALL(sub_00DE156B); RECOMP_FLAGS_IN(); uint32_t _zoc_ok = (eax == 1u); POPAD(); if (!_zoc_ok) goto L_004AEB1F; } else if (CMP_NE(_flag_a, _flag_b)) goto L_004AEB1F; /* c3x:SKIP_SEA_UNITS_FOR_LAND_ZOC */",
                "SKIP_SEA_UNITS_FOR_LAND_ZOC",
            ),
        ),
        (
            "ZOC_CHECK_ATTACKER_ANIM_FIELD_111",
            "recomp_0010.c",
            lambda t: _replace_once(
                t,
                "    if (TEST_Z(_flag_a, _flag_b)) goto L_004AEEFA; /* 0x004AEC26: je 0x4aeefa */",
                "    if (MEM8(0x004AEC26u) != 0x90u && TEST_Z(_flag_a, _flag_b)) goto L_004AEEFA; /* c3x:ZOC_CHECK_ATTACKER_ANIM_FIELD_111 */",
                "ZOC_CHECK_ATTACKER_ANIM_FIELD_111",
            ),
        ),
        (
            "SKIP_ZOC_FOR_ONE_HP_LAND_UNIT",
            "recomp_0010.c",
            lambda t: _replace_once(
                t,
                "    if (CMP_LE(_flag_a, _flag_b)) goto L_004AEF0C; /* 0x004AE3CA: jle 0x4aef0c */",
                "    if (MEM8(0x004AE3CAu) != 0x90u && CMP_LE(_flag_a, _flag_b)) goto L_004AEF0C; /* c3x:SKIP_ZOC_FOR_ONE_HP_LAND_UNIT */",
                "SKIP_ZOC_FOR_ONE_HP_LAND_UNIT",
            ),
        ),
        (
            "SKIP_ZOC_FOR_ONE_HP_SEA_UNIT",
            "recomp_0010.c",
            lambda t: _replace_once(
                t,
                "    if (CMP_LE(_flag_a, _flag_b)) goto L_004AEF0C; /* 0x004AE405: jle 0x4aef0c */",
                "    if (MEM8(0x004AE405u) != 0x90u && CMP_LE(_flag_a, _flag_b)) goto L_004AEF0C; /* c3x:SKIP_ZOC_FOR_ONE_HP_SEA_UNIT */",
                "SKIP_ZOC_FOR_ONE_HP_SEA_UNIT",
            ),
        ),
        # 33. compact_luxury_display_on_city_screen
        (
            "LUXURY_BOX_ROW_HEIGHT",
            "recomp_0001.c",
            lambda t: _replace_once(
                t,
                "    eax = MEM32(esp + 0x38); /* 0x0041E04C: mov eax, dword ptr [esp + 0x38] */",
                "    eax = (MEM8(0x0041E04Cu) == 0x31u) ? 0x10u : MEM32(esp + 0x38); /* c3x:LUXURY_BOX_ROW_HEIGHT */",
                "LUXURY_BOX_ROW_HEIGHT",
            ),
        ),
        # 34. compact_strategic_resource_display_on_city_screen
        (
            "MOST_STRAT_RES_ON_CITY_SCREEN",
            "recomp_0001.c",
            lambda t: _replace_once(
                t,
                "    /* cmp MEM32(esp + 0x14), 8 */ /* 0x0041BF1F: cmp dword ptr [esp + 0x14], 8 */\n"
                "    _flag_a = (uint32_t)(MEM32(esp + 0x14)); _flag_b = (uint32_t)(8);",
                "    /* cmp MEM32(esp + 0x14), 8 */ /* 0x0041BF1F: cmp dword ptr [esp + 0x14], 8 */\n"
                "    _flag_a = (uint32_t)(MEM32(esp + 0x14)); _flag_b = (uint32_t)MEM8(0x0041BF23u); /* c3x:MOST_STRAT_RES_ON_CITY_SCREEN */",
                "MOST_STRAT_RES_ON_CITY_SCREEN",
            ),
        ),
        # 35. city_work_radius > 2
        (
            "REDUNDANT_CHECK_ON_WORK_AREA_HOVER",
            "recomp_0002.c",
            lambda t: _replace_once(
                t,
                "    if (CMP_GE(_flag_a, _flag_b)) goto L_00421D4D; /* 0x00421B52: jge 0x421d4d */",
                "    if (MEM8(0x00421B52u) != 0x90u && CMP_GE(_flag_a, _flag_b)) goto L_00421D4D; /* c3x:REDUNDANT_CHECK_ON_WORK_AREA_HOVER */",
                "REDUNDANT_CHECK_ON_WORK_AREA_HOVER",
            ),
        ),
        # 36. workable_tile_count - 1 (pollution spawn mod)
        (
            "SPAWN_POLLUTION_MOD",
            "recomp_0010.c",
            lambda t: _replace_once(
                t,
                "    ecx = 0x14u; /* 0x004B9F6D: mov ecx, 0x14 */",
                "    ecx = MEM32(0x004B9F6Eu); /* c3x:SPAWN_POLLUTION_MOD */",
                "SPAWN_POLLUTION_MOD",
            ),
        ),
        # 37. patch_premature_truncation_of_found_paths
        (
            "PATHFINDER_RECONSTRUCTION_MAX_LEN",
            "recomp_0023.c",
            lambda t: _replace_once(
                t,
                "    /* cmp ecx, 0x100u */ /* 0x0058DFE5: cmp ecx, 0x100 */\n"
                "    _flag_a = (uint32_t)(ecx); _flag_b = (uint32_t)(0x100u);",
                "    /* cmp ecx, 0x100u */ /* 0x0058DFE5: cmp ecx, 0x100 */\n"
                "    _flag_a = (uint32_t)(ecx); _flag_b = MEM32(0x0058DFE7u); /* c3x:PATHFINDER_RECONSTRUCTION_MAX_LEN */",
                "PATHFINDER_RECONSTRUCTION_MAX_LEN",
            ),
        ),
        # 38-41. city_limit & tradable cities size
        (
            "CITY_LIM_CMP_IN_CONT_BEGIN_TURN",
            "recomp_0004.c",
            lambda t: _replace_once(
                t,
                "    /* cmp ecx, 0x200u */ /* 0x00447EF6: cmp ecx, 0x200 */\n"
                "    _flag_a = (uint32_t)(ecx); _flag_b = (uint32_t)(0x200u);",
                "    /* cmp ecx, 0x200u */ /* 0x00447EF6: cmp ecx, 0x200 */\n"
                "    _flag_a = (uint32_t)(ecx); _flag_b = MEM32(0x00447EF8u); /* c3x:CITY_LIM_CMP_IN_CONT_BEGIN_TURN */",
                "CITY_LIM_CMP_IN_CONT_BEGIN_TURN",
            ),
        ),
        (
            "CITY_LIM_CMP_IN_CREATE_CITY",
            "recomp_0022.c",
            lambda t: _replace_once(
                t,
                "    /* cmp eax, 0x200u */ /* 0x0057275D: cmp eax, 0x200 */\n"
                "    _flag_a = (uint32_t)(eax); _flag_b = (uint32_t)(0x200u);",
                "    /* cmp eax, 0x200u */ /* 0x0057275D: cmp eax, 0x200 */\n"
                "    _flag_a = (uint32_t)(eax); _flag_b = MEM32(0x0057275Eu); /* c3x:CITY_LIM_CMP_IN_CREATE_CITY */",
                "CITY_LIM_CMP_IN_CREATE_CITY",
            ),
        ),
        (
            "MAX_TRADABLE_CITY_ID",
            "recomp_0016.c",
            lambda t: _replace_once(
                t,
                "    /* cmp ebp, 0x200u */ /* 0x0051A055: cmp ebp, 0x200 */\n"
                "    _flag_a = (uint32_t)(ebp); _flag_b = (uint32_t)(0x200u);",
                "    /* cmp ebp, 0x200u */ /* 0x0051A055: cmp ebp, 0x200 */\n"
                "    _flag_a = (uint32_t)(ebp); _flag_b = MEM32(0x0051A057u); /* c3x:MAX_TRADABLE_CITY_ID */",
                "MAX_TRADABLE_CITY_ID",
            ),
        ),
        (
            "TRADABLE_CITIES_SIZE_TO_CLEAR",
            "recomp_0015.c",
            lambda t: _replace_once(
                t,
                "    /* cmp eax, 0x1800u */ /* 0x0050F8EA: cmp eax, 0x1800 */\n"
                "    _flag_a = (uint32_t)(eax); _flag_b = (uint32_t)(0x1800u);",
                "    /* cmp eax, 0x1800u */ /* 0x0050F8EA: cmp eax, 0x1800 */\n"
                "    _flag_a = (uint32_t)(eax); _flag_b = MEM32(0x0050F8EBu); /* c3x:TRADABLE_CITIES_SIZE_TO_CLEAR */",
                "TRADABLE_CITIES_SIZE_TO_CLEAR",
            ),
        ),
        # 42. years_to_double_building_culture (0x3B cmp [0x688C9C] vs 0x3D cmp imm32)
        (
            "CULTURE_DOUBLING_TIME_CMP_INSTR",
            "recomp_0014.c",
            lambda t: _replace_once(
                t,
                "    /* cmp eax, MEM32(0x688C9C) */ /* 0x005024E6: cmp eax, dword ptr [0x688c9c] */\n"
                "    _flag_a = (uint32_t)(eax); _flag_b = (uint32_t)(MEM32(0x688C9C));",
                "    /* cmp eax, MEM32(0x688C9C) */ /* 0x005024E6: cmp eax, dword ptr [0x688c9c] */\n"
                "    _flag_a = (uint32_t)(eax); _flag_b = (MEM8(0x005024E6u) == 0x3Du) ? MEM32(0x005024E7u) : MEM32(0x688C9C); /* c3x:CULTURE_DOUBLING_TIME_CMP_INSTR */",
                "CULTURE_DOUBLING_TIME_CMP_INSTR",
            ),
        ),
        # 43. accentuate_cities_on_minimap (sub_00DE1D3D)
        (
            "GET_PIXEL_FOR_DRAW_CITY_DOT",
            "recomp_0023.c",
            lambda t: _replace_once(
                t,
                "    PUSH32(esp, ebp); /* 0x005863CB: push ebp */\n"
                "    PUSH32(esp, ebx); /* 0x005863CC: push ebx */\n"
                "    RECOMP_ICALL(MEM32(edx + 0x1C)); /* 0x005863CD: call dword ptr [edx + 0x1c] */\n"
                "    RECOMP_FLAGS_IN();",
                "    if (MEM8(0x005863CBu) == 0xE9u) { PUSH32(esp, ebp); PUSH32(esp, ebx); RECOMP_CALL(sub_00DE1D3D); RECOMP_FLAGS_IN(); }\n"
                "    else { PUSH32(esp, ebp); PUSH32(esp, ebx); RECOMP_ICALL(MEM32(edx + 0x1C)); RECOMP_FLAGS_IN(); } /* c3x:GET_PIXEL_FOR_DRAW_CITY_DOT */",
                "GET_PIXEL_FOR_DRAW_CITY_DOT",
            ),
        ),
        # 44. allow_adjacent_resources_of_different_types (0x7D -> 0xEB)
        (
            "RES_CHECK_JUMP_TILE_INDEX_AT_LEAST_9",
            "recomp_0029.c",
            lambda t: _replace_once(
                t,
                "    if (CMP_GE(_flag_a, _flag_b)) goto L_00603459; /* 0x00603442: jge 0x603459 */",
                "    if (MEM8(0x00603442u) == 0xEBu || CMP_GE(_flag_a, _flag_b)) goto L_00603459; /* c3x:RES_CHECK_JUMP_TILE_INDEX_AT_LEAST_9 */",
                "RES_CHECK_JUMP_TILE_INDEX_AT_LEAST_9",
            ),
        ),
        # 45. tiles_per_non_luxury_resource (sub_00DE1E6F)
        (
            "RESOURCE_GEN_TILE_COUNT_DIV",
            "recomp_0029.c",
            lambda t: _replace_once(
                t,
                "    SET_LO16(ecx, MEM16(esi + 0x40)); /* 0x00602AF6: mov cx, word ptr [esi + 0x40] */\n"
                "    if (5u) _cf = (((ecx) >> 4) & 1u); /* 0x00602AFA: shr ecx, 5 */\n"
                "    if (5u) { _flag_a = recomp_flags_pack((ecx >> 5u), _cf, 0, 0); _flag_b = 0; _flag_k = FK_EFLAGS; }\n"
                "    ecx = ecx >> 5u; /* 0x00602AFA: shr ecx, 5 */",
                "    if (MEM8(0x00602AF6u) == 0xE9u) { uint32_t _fk=_flag_k,_fa=_flag_a,_fb=_flag_b,_cf0=_cf; PUSH32(esp,eax); PUSH32(esp,edx); ecx=(uint32_t)MEM16(esi+0x40); RECOMP_CALL(sub_00DE1E6F); ecx=eax; edx=POP32_VAL(esp); eax=POP32_VAL(esp); _flag_k=_fk; _flag_a=_fa; _flag_b=_fb; _cf=_cf0; }\n"
                "    else { SET_LO16(ecx, MEM16(esi + 0x40)); _cf = (((ecx) >> 4) & 1u); ecx = ecx >> 5u; _flag_a = recomp_flags_pack(ecx, _cf, 0, 0); _flag_b = 0; _flag_k = FK_EFLAGS; } /* c3x:RESOURCE_GEN_TILE_COUNT_DIV */",
                "RESOURCE_GEN_TILE_COUNT_DIV",
            ),
        ),
        # 46. aircraft_victory_animation
        (
            "SKIP_VICTORY_ANIM_IF_AIR",
            "recomp_0026.c",
            lambda t: _replace_once(
                t,
                "    if (CMP_EQ(_flag_a, _flag_b)) goto L_005CE357; /* 0x005CDE95: je 0x5ce357 */",
                "    if (MEM8(0x005CDE95u) != 0x90u && CMP_EQ(_flag_a, _flag_b)) goto L_005CE357; /* c3x:SKIP_VICTORY_ANIM_IF_AIR */",
                "SKIP_VICTORY_ANIM_IF_AIR",
            ),
        ),
        # 47. allow_corruption_in_capital
        (
            "CORRUPTION_CAPITAL_CHECK",
            "recomp_0010.c",
            lambda t: _replace_once(
                t,
                "    if (TEST_NZ(_flag_a, _flag_b)) goto L_004B81C1; /* 0x004B81B5: jne 0x4b81c1 */",
                "    if (MEM8(0x004B81B5u) == 0xEBu || TEST_NZ(_flag_a, _flag_b)) goto L_004B81C1; /* c3x:CORRUPTION_CAPITAL_CHECK */",
                "CORRUPTION_CAPITAL_CHECK",
            ),
        ),
        # 48. special_capital_decorruption_effect
        (
            "ADD_CAPITAL_CORRUPTION_BUILDING_EFFECT",
            "recomp_0010.c",
            lambda t: _replace_once(
                t,
                "    ebp = ebx + 0xA; /* 0x004B8272: lea ebp, [ebx + 0xa] */",
                "    ebp = ebx + (int32_t)(int8_t)MEM8(0x004B8274u); /* c3x:ADD_CAPITAL_CORRUPTION_BUILDING_EFFECT */",
                "ADD_CAPITAL_CORRUPTION_BUILDING_EFFECT",
            ),
        ),
        # 49-53. unit visibility radius
        (
            "UNIT_VISIBILITY_RADIUS_1",
            "recomp_0026.c",
            lambda t: _replace_once(
                t,
                "    ebp = 0x31u; /* 0x005C8CD5: mov ebp, 0x31 */",
                "    ebp = MEM32(0x005C8CD6u); /* c3x:UNIT_VISIBILITY_RADIUS_1 */",
                "UNIT_VISIBILITY_RADIUS_1",
            ),
        ),
        (
            "UNIT_VISIBILITY_RADIUS_2",
            "recomp_0026.c",
            lambda t: _replace_once(
                t,
                "    MEM32(esp + 0x2C) = 0x31u; /* 0x005C8D72: mov dword ptr [esp + 0x2c], 0x31 */",
                "    MEM32(esp + 0x2C) = MEM32(0x005C8D76u); /* c3x:UNIT_VISIBILITY_RADIUS_2 */",
                "UNIT_VISIBILITY_RADIUS_2",
            ),
        ),
        (
            "UNIT_VISIBILITY_RADIUS_3",
            "recomp_0026.c",
            lambda t: _replace_once(
                t,
                "    /* cmp LO16(ebp), 0x31u */ /* 0x005C90CA: cmp bp, 0x31 */\n"
                "    _flag_a = (uint32_t)(LO16(ebp)) << 16; _flag_b = (uint32_t)(0x31u) << 16;",
                "    /* cmp LO16(ebp), 0x31u */ /* 0x005C90CA: cmp bp, 0x31 */\n"
                "    _flag_a = (uint32_t)(LO16(ebp)) << 16; _flag_b = (uint32_t)(MEM8(0x005C90CDu)) << 16; /* c3x:UNIT_VISIBILITY_RADIUS_3 */",
                "UNIT_VISIBILITY_RADIUS_3",
            ),
        ),
        (
            "UNIT_TO_UNIT_VISIBILITY_RADIUS",
            "recomp_0027.c",
            lambda t: _replace_once(
                t,
                "    /* cmp LO16(ebp), 0x31u */ /* 0x005D6FF2: cmp bp, 0x31 */\n"
                "    _flag_a = (uint32_t)(LO16(ebp)) << 16; _flag_b = (uint32_t)(0x31u) << 16;",
                "    /* cmp LO16(ebp), 0x31u */ /* 0x005D6FF2: cmp bp, 0x31 */\n"
                "    _flag_a = (uint32_t)(LO16(ebp)) << 16; _flag_b = (uint32_t)(MEM8(0x005D6FF5u)) << 16; /* c3x:UNIT_TO_UNIT_VISIBILITY_RADIUS */",
                "UNIT_TO_UNIT_VISIBILITY_RADIUS",
            ),
        ),
        (
            "CIV_UNIT_VISIBILITY_RADIUS",
            "recomp_0026.c",
            lambda t: _replace_once(
                t,
                "    /* cmp eax, 0x19u */ /* 0x005CA331: cmp eax, 0x19 */\n"
                "    _flag_a = (uint32_t)(eax); _flag_b = (uint32_t)(0x19u);",
                "    /* cmp eax, 0x19u */ /* 0x005CA331: cmp eax, 0x19 */\n"
                "    _flag_a = (uint32_t)(eax); _flag_b = (uint32_t)MEM8(0x005CA333u); /* c3x:CIV_UNIT_VISIBILITY_RADIUS */",
                "CIV_UNIT_VISIBILITY_RADIUS",
            ),
        ),
        # 54-57. enable_alternate_view_distance_logic (UTC_SEA_CMP_1..4)
        (
            "UTC_SEA_CMP_1",
            "recomp_0026.c",
            lambda t: _replace_once(
                t,
                "    /* cmp MEM32(edx + ecx * 8 + 0x9C), 1 */ /* 0x005CD745: cmp dword ptr [edx + ecx*8 + 0x9c], 1 */\n"
                "    _flag_a = (uint32_t)(MEM32(edx + ecx * 8 + 0x9C)); _flag_b = (uint32_t)(1);",
                "    /* cmp MEM32(edx + ecx * 8 + 0x9C), 1 */ /* 0x005CD745: cmp dword ptr [edx + ecx*8 + 0x9c], 1 */\n"
                "    if (MEM8(0x005CD745u) == 0x66u) { _flag_a = edx; _flag_b = edx; } else { _flag_a = (uint32_t)(MEM32(edx + ecx * 8 + 0x9C)); _flag_b = (uint32_t)(1); } /* c3x:UTC_SEA_CMP_1 */",
                "UTC_SEA_CMP_1",
            ),
        ),
        (
            "UTC_SEA_CMP_2",
            "recomp_0027.c",
            lambda t: _replace_once(
                t,
                "    /* cmp MEM32(edx + ecx * 8 + 0x9C), 1 */ /* 0x005D529C: cmp dword ptr [edx + ecx*8 + 0x9c], 1 */\n"
                "    _flag_a = (uint32_t)(MEM32(edx + ecx * 8 + 0x9C)); _flag_b = (uint32_t)(1);",
                "    /* cmp MEM32(edx + ecx * 8 + 0x9C), 1 */ /* 0x005D529C: cmp dword ptr [edx + ecx*8 + 0x9c], 1 */\n"
                "    if (MEM8(0x005D529Cu) == 0x66u) { _flag_a = edx; _flag_b = edx; } else { _flag_a = (uint32_t)(MEM32(edx + ecx * 8 + 0x9C)); _flag_b = (uint32_t)(1); } /* c3x:UTC_SEA_CMP_2 */",
                "UTC_SEA_CMP_2",
            ),
        ),
        (
            "UTC_SEA_CMP_3",
            "recomp_0027.c",
            lambda t: _replace_once(
                t,
                "    /* cmp MEM32(edx + ecx * 8 + 0x9C), 1 */ /* 0x005D5418: cmp dword ptr [edx + ecx*8 + 0x9c], 1 */\n"
                "    _flag_a = (uint32_t)(MEM32(edx + ecx * 8 + 0x9C)); _flag_b = (uint32_t)(1);",
                "    /* cmp MEM32(edx + ecx * 8 + 0x9C), 1 */ /* 0x005D5418: cmp dword ptr [edx + ecx*8 + 0x9c], 1 */\n"
                "    if (MEM8(0x005D5418u) == 0x66u) { _flag_a = edx; _flag_b = edx; } else { _flag_a = (uint32_t)(MEM32(edx + ecx * 8 + 0x9C)); _flag_b = (uint32_t)(1); } /* c3x:UTC_SEA_CMP_3 */",
                "UTC_SEA_CMP_3",
            ),
        ),
        (
            "UTC_SEA_CMP_4",
            "recomp_0027.c",
            lambda t: _replace_once(
                t,
                "    /* cmp MEM32(eax + ecx + 0x9C), 1 */ /* 0x005D6D08: cmp dword ptr [eax + ecx + 0x9c], 1 */\n"
                "    _flag_a = (uint32_t)(MEM32(eax + ecx + 0x9C)); _flag_b = (uint32_t)(1);",
                "    /* cmp MEM32(eax + ecx + 0x9C), 1 */ /* 0x005D6D08: cmp dword ptr [eax + ecx + 0x9c], 1 */\n"
                "    if (MEM8(0x005D6D08u) == 0x66u) { _flag_a = edx; _flag_b = edx; } else { _flag_a = (uint32_t)(MEM32(eax + ecx + 0x9C)); _flag_b = (uint32_t)(1); } /* c3x:UTC_SEA_CMP_4 */",
                "UTC_SEA_CMP_4",
            ),
        ),
        # 58-85. C3X return-address checks (push real Steam return VA instead of RECOMP_RETADDR=0u)
        (
            "RET_ADDR_CHECK_BARB_CAMP_TO_DEFEND",
            "recomp_0005.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_ICALL(MEM32(edx + 0x1C)); /* 0x00451C42: call dword ptr [edx + 0x1c] */",
                "    RECOMP_ICALL_RET(MEM32(edx + 0x1C), 0x00451C45u); /* c3x:RET_ADDR_CHECK_BARB_CAMP_TO_DEFEND */",
                "RET_ADDR_CHECK_BARB_CAMP_TO_DEFEND",
            ),
        ),
        (
            "RET_DESPAWN_CRUISE_MISSILE_DEFENDER",
            "recomp_0010.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_005CA720); /* 0x004A9E14: call 0x5ca720 */",
                "    RECOMP_CALL_RET(sub_005CA720, 0x004A9E19u); /* c3x:RET_DESPAWN_CRUISE_MISSILE_DEFENDER */",
                "RET_DESPAWN_CRUISE_MISSILE_DEFENDER",
            ),
        ),
        (
            "RET_DESPAWN_DO_BOMBARD_TILE",
            "recomp_0010.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_005CA720); /* 0x004AB0FF: call 0x5ca720 */",
                "    RECOMP_CALL_RET(sub_005CA720, 0x004AB104u); /* c3x:RET_DESPAWN_DO_BOMBARD_TILE */",
                "RET_DESPAWN_DO_BOMBARD_TILE",
            ),
        ),
        (
            "RET_DESPAWN_FIGHT_1",
            "recomp_0010.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_005CA720); /* 0x004AD099: call 0x5ca720 */",
                "    RECOMP_CALL_RET(sub_005CA720, 0x004AD09Eu); /* c3x:RET_DESPAWN_FIGHT_1 */",
                "RET_DESPAWN_FIGHT_1",
            ),
        ),
        (
            "RET_DESPAWN_FIGHT_2",
            "recomp_0010.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_005CA720); /* 0x004ADBA6: call 0x5ca720 */",
                "    RECOMP_CALL_RET(sub_005CA720, 0x004ADBABu); /* c3x:RET_DESPAWN_FIGHT_2 */",
                "RET_DESPAWN_FIGHT_2",
            ),
        ),
        (
            "RET_CITY_M22_SPAWN_UNIT_IF_DONE",
            "recomp_0011.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_ICALL(MEM32(eax + 0x58)); /* 0x004C0740: call dword ptr [eax + 0x58] */",
                "    RECOMP_ICALL_RET(MEM32(eax + 0x58), 0x004C0743u); /* c3x:RET_CITY_M22_SPAWN_UNIT_IF_DONE */",
                "RET_CITY_M22_SPAWN_UNIT_IF_DONE",
            ),
        ),
        (
            "RET_CITY_M22_ADD_BUILDING_IF_DONE_1",
            "recomp_0011.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_ICALL(MEM32(edx + 0x58)); /* 0x004C0C40: call dword ptr [edx + 0x58] */",
                "    RECOMP_ICALL_RET(MEM32(edx + 0x58), 0x004C0C43u); /* c3x:RET_CITY_M22_ADD_BUILDING_IF_DONE_1 */",
                "RET_CITY_M22_ADD_BUILDING_IF_DONE_1",
            ),
        ),
        (
            "RET_CITY_M22_ADD_BUILDING_IF_DONE_2",
            "recomp_0011.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_ICALL(MEM32(edx + 0x58)); /* 0x004C0D32: call dword ptr [edx + 0x58] */",
                "    RECOMP_ICALL_RET(MEM32(edx + 0x58), 0x004C0D35u); /* c3x:RET_CITY_M22_ADD_BUILDING_IF_DONE_2 */",
                "RET_CITY_M22_ADD_BUILDING_IF_DONE_2",
            ),
        ),
        (
            "RET_FIND_CENTER_NP_SPOTLIGHT",
            "recomp_0011.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_ICALL(MEM32(eax + 0x70)); /* 0x004CCC44: call dword ptr [eax + 0x70] */",
                "    RECOMP_ICALL_RET(MEM32(eax + 0x70), 0x004CCC47u); /* c3x:RET_FIND_CENTER_NP_SPOTLIGHT */",
                "RET_FIND_CENTER_NP_SPOTLIGHT",
            ),
        ),
        (
            "RET_DRAW_PEDIA_BOMBARD_RANGE",
            "recomp_0012.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_00E37E48); /* 0x004DDB05: call 0xe37e48 */",
                "    RECOMP_CALL_RET(sub_00E37E48, 0x004DDB0Au); /* c3x:RET_DRAW_PEDIA_BOMBARD_RANGE */",
                "RET_DRAW_PEDIA_BOMBARD_RANGE",
            ),
        ),
        (
            "RET_SET_SELECTED_UNIT_WAIT",
            "recomp_0013.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_004E4440); /* 0x004E356B: call 0x4e4440 */",
                "    RECOMP_CALL_RET(sub_004E4440, 0x004E3570u); /* c3x:RET_SET_SELECTED_UNIT_WAIT */",
                "RET_SET_SELECTED_UNIT_WAIT",
            ),
        ),
        (
            "RET_OPEN_UNIT_MENU",
            "recomp_0013.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_0063B9F0); /* 0x004F2735: call 0x63b9f0 */",
                "    RECOMP_CALL_RET(sub_0063B9F0, 0x004F273Au); /* c3x:RET_OPEN_UNIT_MENU */",
                "RET_OPEN_UNIT_MENU",
            ),
        ),
        (
            "RET_SETUP_INITIAL_GOLD_ASK",
            "recomp_0015.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_ICALL(MEM32(eax + 0x170)); /* 0x00513347: call dword ptr [eax + 0x170] */",
                "    RECOMP_ICALL_RET(MEM32(eax + 0x170), 0x0051334Du); /* c3x:RET_SETUP_INITIAL_GOLD_ASK */",
                "RET_SETUP_INITIAL_GOLD_ASK",
            ),
        ),
        (
            "RET_SETUP_INITIAL_GOLD_OFFER",
            "recomp_0015.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_ICALL(MEM32(eax + 0x170)); /* 0x00513668: call dword ptr [eax + 0x170] */",
                "    RECOMP_ICALL_RET(MEM32(eax + 0x170), 0x0051366Eu); /* c3x:RET_SETUP_INITIAL_GOLD_OFFER */",
                "RET_SETUP_INITIAL_GOLD_OFFER",
            ),
        ),
        (
            "RET_SETUP_MODIFY_GOLD_ASK",
            "recomp_0015.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_ICALL(MEM32(eax + 0x170)); /* 0x00515D9B: call dword ptr [eax + 0x170] */",
                "    RECOMP_ICALL_RET(MEM32(eax + 0x170), 0x00515DA1u); /* c3x:RET_SETUP_MODIFY_GOLD_ASK */",
                "RET_SETUP_MODIFY_GOLD_ASK",
            ),
        ),
        (
            "RET_SETUP_MODIFY_GOLD_OFFER",
            "recomp_0015.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_ICALL(MEM32(eax + 0x170)); /* 0x00516002: call dword ptr [eax + 0x170] */",
                "    RECOMP_ICALL_RET(MEM32(eax + 0x170), 0x00516008u); /* c3x:RET_SETUP_MODIFY_GOLD_OFFER */",
                "RET_SETUP_MODIFY_GOLD_OFFER",
            ),
        ),
        (
            "RET_SMALL_WONDER_FREE_IMPROVS",
            "recomp_0021.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_00543650); /* 0x00566533: call 0x543650 */",
                "    RECOMP_CALL_RET(sub_00543650, 0x00566538u); /* c3x:RET_SMALL_WONDER_FREE_IMPROVS */",
                "RET_SMALL_WONDER_FREE_IMPROVS",
            ),
        ),
        (
            "RET_DESPAWN_BOUNCE_TRESPASSING",
            "recomp_0022.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_005CA720); /* 0x00571D7E: call 0x5ca720 */",
                "    RECOMP_CALL_RET(sub_005CA720, 0x00571D83u); /* c3x:RET_DESPAWN_BOUNCE_TRESPASSING */",
                "RET_DESPAWN_BOUNCE_TRESPASSING",
            ),
        ),
        (
            "RET_UNLOCK_TECH_AT_INIT_1",
            "recomp_0022.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_0056D9E0); /* 0x005747ED: call 0x56d9e0 */",
                "    RECOMP_CALL_RET(sub_0056D9E0, 0x005747F2u); /* c3x:RET_UNLOCK_TECH_AT_INIT_1 */",
                "RET_UNLOCK_TECH_AT_INIT_1",
            ),
        ),
        (
            "RET_UNLOCK_TECH_AT_INIT_3",
            "recomp_0022.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_0056D9E0); /* 0x00574875: call 0x56d9e0 */",
                "    RECOMP_CALL_RET(sub_0056D9E0, 0x0057487Au); /* c3x:RET_UNLOCK_TECH_AT_INIT_3 */",
                "RET_UNLOCK_TECH_AT_INIT_3",
            ),
        ),
        (
            "RET_UNLOCK_TECH_AT_INIT_2",
            "recomp_0022.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_0056D9E0); /* 0x00574CD6: call 0x56d9e0 */",
                "    RECOMP_CALL_RET(sub_0056D9E0, 0x00574CD6u); /* c3x:RET_UNLOCK_TECH_AT_INIT_2 */",
                "RET_UNLOCK_TECH_AT_INIT_2",
            ),
        ),
        (
            "RET_LOAD_SCENARIO_RESUME_SAVE_2",
            "recomp_0024.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_005A8660); /* 0x005A886D: call 0x5a8660 */",
                "    RECOMP_CALL_RET(sub_005A8660, 0x005A8872u); /* c3x:RET_LOAD_SCENARIO_RESUME_SAVE_2 */",
                "RET_LOAD_SCENARIO_RESUME_SAVE_2",
            ),
        ),
        (
            "RET_LOAD_SCENARIO_PREVIEW",
            "recomp_0024.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_005A8660); /* 0x005A8FD4: call 0x5a8660 */",
                "    RECOMP_CALL_RET(sub_005A8660, 0x005A8FD9u); /* c3x:RET_LOAD_SCENARIO_PREVIEW */",
                "RET_LOAD_SCENARIO_PREVIEW",
            ),
        ),
        (
            "RET_DESPAWN_NUKE_DAMAGE",
            "recomp_0026.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_00E31D1C); /* 0x005C3199: call 0xe31d1c */",
                "    RECOMP_CALL_RET(sub_00E31D1C, 0x005C319Eu); /* c3x:RET_DESPAWN_NUKE_DAMAGE */",
                "RET_DESPAWN_NUKE_DAMAGE",
            ),
        ),
        (
            "RET_DESPAWN_DO_CAPTURE_UNITS",
            "recomp_0026.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_005CA720); /* 0x005C6E73: call 0x5ca720 */",
                "    RECOMP_CALL_RET(sub_005CA720, 0x005C6E78u); /* c3x:RET_DESPAWN_DO_CAPTURE_UNITS */",
                "RET_DESPAWN_DO_CAPTURE_UNITS",
            ),
        ),
        (
            "RET_DESPAWN_RECURSIVE",
            "recomp_0026.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_005CA720); /* 0x005CABEC: call 0x5ca720 */",
                "    RECOMP_CALL_RET(sub_005CA720, 0x005CABF1u); /* c3x:RET_DESPAWN_RECURSIVE */",
                "RET_DESPAWN_RECURSIVE",
            ),
        ),
        (
            "RET_DESPAWN_TRY_FLYING_OVER_TILE",
            "recomp_0027.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_CALL(sub_005CA720); /* 0x005D5EB6: call 0x5ca720 */",
                "    RECOMP_CALL_RET(sub_005CA720, 0x005D5EBBu); /* c3x:RET_DESPAWN_TRY_FLYING_OVER_TILE */",
                "RET_DESPAWN_TRY_FLYING_OVER_TILE",
            ),
        ),
        (
            "RET_MANAGE_CITY_AFTER_POLLUTION",
            "recomp_0027.c",
            lambda t: _replace_once(
                t,
                "    RECOMP_ICALL(MEM32(edx + 0x38)); /* 0x005E9938: call dword ptr [edx + 0x38] */",
                "    RECOMP_ICALL_RET(MEM32(edx + 0x38), 0x005E993Bu); /* c3x:RET_MANAGE_CITY_AFTER_POLLUTION */",
                "RET_MANAGE_CITY_AFTER_POLLUTION",
            ),
        ),
    ]


def _patch_houseboat(text):
    if "/* c3x:HOUSEBOAT_BUG_PATCH */" in text:
        return text
    pat = re.compile(
        r"(L_0045C56F:\n)(.*?RECOMP_CALL\(sub_005E0900\);[^\n]*\n    RECOMP_FLAGS_IN\(\);\n)(?=    edx = MEM32\(eax\); /\* 0x0045C596:)",
        re.S,
    )
    matches = list(pat.finditer(text))
    if len(matches) != 1:
        raise RuntimeError(f"[c3x_hooks] expected 1 match for HOUSEBOAT_BUG_PATCH, found {len(matches)}")
    m = matches[0]
    orig_body = m.group(2)
    repl = (
        m.group(1)
        + "    if (MEM8(0x0045C56Fu) == 0x50u && MEM8(0x0045C570u) == 0xE8u) { PUSH32(esp, eax); RECOMP_CALL(sub_00DADBC4); RECOMP_FLAGS_IN(); } /* c3x:HOUSEBOAT_BUG_PATCH */\n"
        + "    else {\n"
        + orig_body
        + "    }\n"
    )
    return text[:m.start()] + repl + text[m.end():]


def apply_hooks(gen_dir, meta_path=None):
    if meta_path and os.path.exists(meta_path):
        meta = json.load(open(meta_path))
        airlocks = meta.get("airlocks", {})
        expected_helpers = {
            "tile_at_city_or_null": "0x00DADBC4",
            "calc_city_center_base_food": "0x00DE1DE3",
            "calc_resource_gen_limit": "0x00DE1E6F",
            "filter_zoc_candidate": "0x00DE156B",
            "patch_get_pixel_to_draw_city_dot": "0x00DE1D3D",
            "intercept_set_resource_bit": "0x00DDFDB3",
        }
        for k, want in expected_helpers.items():
            got = airlocks.get(k, "")
            if got.upper() != want.upper():
                raise RuntimeError(f"[c3x_hooks] helper VA mismatch for {k}: expected {want}, got {got}")

    sites = _make_site_list()
    # Replace HOUSEBOAT_BUG_PATCH transform cleanly
    fixed_sites = []
    for name, fn, tf in sites:
        if name == "HOUSEBOAT_BUG_PATCH":
            fixed_sites.append((name, fn, _patch_houseboat))
        else:
            fixed_sites.append((name, fn, tf))

    # Load all generated chunk files so hooks survive chunk-index shifts
    # across different disasm32/vtable_scan runs.
    all_files = sorted(
        f for f in os.listdir(gen_dir)
        if f.startswith("recomp_") and f.endswith(".c") and f not in ("recomp_dispatch.c", "recomp_part.c")
    )
    texts = {}
    for fn in all_files:
        fp = os.path.join(gen_dir, fn)
        with open(fp, "r", encoding="utf-8", errors="replace") as f:
            texts[fn] = f.read()

    dirty = set()
    applied = 0
    for name, hinted_fn, tf in fixed_sites:
        marker = f"/* c3x:{name} */"
        if any(marker in texts[fn] for fn in all_files):
            applied += 1
            continue

        order = ([hinted_fn] if hinted_fn in texts else []) + [fn for fn in all_files if fn != hinted_fn]
        matched_fns = []
        last_err = None
        for fn in order:
            try:
                updated = tf(texts[fn])
            except RuntimeError as e:
                last_err = e
                continue
            if updated != texts[fn]:
                texts[fn] = updated
                dirty.add(fn)
                matched_fns.append(fn)
                # Once found in the hinted chunk (or any single chunk), check if
                # it could be duplicated across a chunk boundary only by scanning
                # when hinted_fn didn't match; break immediately on hinted match.
                if fn == hinted_fn:
                    break

        if not matched_fns:
            raise last_err or RuntimeError(f"[c3x_hooks] site {name} matched 0 files in {gen_dir}")
        if hinted_fn not in matched_fns:
            print(f"  [c3x_hooks] {name}: resolved in {', '.join(matched_fns)} (hinted {hinted_fn})")
        applied += 1

    for fn in sorted(dirty):
        fp = os.path.join(gen_dir, fn)
        with open(fp, "w", encoding="utf-8", newline="\n") as f:
            f.write(texts[fn])

    print(f"[c3x_hooks] patched {applied}/{len(fixed_sites)} dynamic config sites across {len(dirty)} files")
    return applied


if __name__ == "__main__":
    _repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    gen = sys.argv[1] if len(sys.argv) > 1 else os.path.join(_repo_root, "src", "recomp", "gen")
    meta = sys.argv[2] if len(sys.argv) > 2 else os.path.join(_repo_root, "work", "c3x_lift_meta.json")
    apply_hooks(gen, meta)
