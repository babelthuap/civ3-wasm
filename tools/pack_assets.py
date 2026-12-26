#!/usr/bin/env python3
"""Pack Civilization III: Conquests assets into demand-paged HTTP-Range packs.

Strictly read-only on the game install directory and work/.
Outputs under web-assets/:
  - packs/core.pack
  - packs/scenarios.pack
  - music/<id>.mp3
  - manifest.json
  - c3x_config_schema.json (disabled stub when --no-c3x is passed)

Supports --verify to validate the generated manifest and pack files.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_STEAM_ROOT = REPO_ROOT / "game"
DEFAULT_WORK_ROOT = REPO_ROOT / "work"
DEFAULT_C3X_ROOT = REPO_ROOT / "work" / "c3x"
DEFAULT_OUT_ROOT = REPO_ROOT / "web-assets"

C3X_ROOT_FILES = (
    "default.c3x_config.ini",
    "default.districts_config.txt",
    "default.districts_natural_wonders_config.txt",
    "default.districts_wonders_config.txt",
    "default.tile_animations.txt",
)
FFPROBE = Path(os.environ.get("FFPROBE") or shutil.which("ffprobe") or "ffprobe")

BLOCK_SIZE = 262144  # 256 KiB
PACK_CORE = 0
PACK_SCENARIOS = 1
WORK_FILES = ("Civ3Conquests.exe", "jgl.dll", "sound.dll")

SKIP_ROOT_FILES = {
    "instscript.vdf",
    "logfile.txt",
    "binkw32.dll",
    "mss32.dll",
    "msvbvm60.dll",
    "jgl.dll",
    "jgld.dll",
    "sound.dll",
}

SKIP_CONQUESTS_FILES = {
    "conquests.ini",
    "steam_appid.txt",
    "lsans.fot",
    "binkw32.dll",
    "mss32.dll",
    "ifc23.dll",
    "steam_api.dll",
    "jgl.dll",
    "sound.dll",
    "civ3conquests.exe",
    "civ3conquestsedit.exe",
    "civ3restarter.exe",
    "testapp3910.exe",
}

SKIP_EXTS = {".exe", ".dll", ".fot"}


def norm_rel(rel: str) -> str:
    return rel.replace("\\", "/").strip("/")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest().lower()


def probe_media(path: Path) -> dict[str, Any]:
    if not FFPROBE.exists() and shutil.which(str(FFPROBE)) is None:
        raise RuntimeError(f"ffprobe not found ({FFPROBE}). Install ffmpeg/ffprobe on PATH or pass --ffprobe.")
    cmd = [
        str(FFPROBE),
        "-v",
        "error",
        "-show_entries",
        "format=duration,bit_rate,size:stream=codec_type,codec_name,width,height,r_frame_rate,avg_frame_rate,sample_rate,channels,bit_rate,nb_frames",
        "-of",
        "json",
        str(path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"ffprobe failed on {path}: {res.stderr.strip()}")
    return json.loads(res.stdout)


def parse_ratio(r: str | None) -> tuple[int, int]:
    if not r or "/" not in r:
        return (0, 1)
    num_s, den_s = r.split("/", 1)
    try:
        num = int(num_s)
        den = int(den_s)
        return (num, den if den > 0 else 1)
    except ValueError:
        return (0, 1)


def is_excluded_dir(parts_lower: tuple[str, ...]) -> bool:
    if not parts_lower:
        return False
    top = parts_lower[0]
    if top == "redist":
        return True
    if top == "civ3ptw" and len(parts_lower) >= 2 and parts_lower[1] == "redist":
        return True
    if top == "conquests" and len(parts_lower) >= 2:
        sub = parts_lower[1]
        if sub in ("redist", "saves"):
            return True
    return False


def is_scenario_rel(low: str) -> bool:
    return (
        low.startswith("conquests/conquests/")
        or low.startswith("conquests/scenarios/")
        or low.startswith("scenarios/")
    )


def boot_priority(low: str) -> int:
    """Lower value = packed earlier at the front of core.pack."""
    if low.startswith("work/"):
        return 0
    if low == "conquests/lsans.ttf" or low == "lsans.ttf":
        return 1
    if low == "conquests/conquests.biq":
        return 2
    if low.startswith("conquests/c3x/"):
        if low.endswith(".ini") or low.endswith(".txt") or "/text/" in low:
            return 2
        return 8
    if low.startswith("conquests/text/"):
        return 3
    if low.startswith("civ3ptw/text/"):
        return 4
    if low.startswith("text/"):
        return 5
    if (
        low.startswith("conquests/art/title/")
        or (low.startswith("conquests/art/") and "title" in low and low.endswith(".pcx"))
        or low in (
            "conquests/cursor.pcx",
            "conquests/civ3xinf.dat",
            "conquests/conquests.mb",
            "conquests/campaignrecord.hof",
            "conquests/civ3.opt",
        )
        or (low.startswith("civ3ptw/") and low.endswith(".pcx"))
    ):
        return 6
    if low.startswith("conquests/"):
        return 10
    if low.startswith("art/"):
        return 20
    if low.startswith("sounds/"):
        return 25
    if low.startswith("civ3ptw/"):
        return 30
    return 40


def ensure_parent_dirs(files_map: dict[str, dict[str, Any]], rel_low: str, rel_orig: str) -> None:
    low_parts = rel_low.split("/")[:-1]
    orig_parts = rel_orig.split("/")[:-1]
    for i in range(1, len(low_parts) + 1):
        d_low = "/".join(low_parts[:i])
        if d_low not in files_map:
            d_orig = "/".join(orig_parts[:i])
            files_map[d_low] = {
                "orig": d_orig,
                "pack": -1,
                "off": 0,
                "size": 0,
                "mtime": 0,
                "is_dir": 1,
            }


def register_file_entry(
    files_map: dict[str, dict[str, Any]],
    rel_orig: str,
    pack_id: int,
    off: int,
    size: int,
    mtime: int,
) -> None:
    rel_low = rel_orig.lower()
    if rel_low in files_map:
        existing = files_map[rel_low]
        raise RuntimeError(
            f"Case-folding collision: {rel_orig!r} collides with {existing['orig']!r}"
        )
    ensure_parent_dirs(files_map, rel_low, rel_orig)
    files_map[rel_low] = {
        "orig": rel_orig,
        "pack": pack_id,
        "off": off,
        "size": size,
        "mtime": mtime,
        "is_dir": 0,
    }


def write_pack(
    pack_path: Path,
    pack_id: int,
    items: list[tuple[str, Path]],
    files_map: dict[str, dict[str, Any]],
) -> int:
    pack_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = pack_path.with_suffix(".pack.part")
    off = 0
    with tmp_path.open("wb") as out:
        for rel_orig, src in items:
            st = src.stat()
            size = st.st_size
            mtime = int(st.st_mtime)
            register_file_entry(files_map, rel_orig, pack_id, off, size, mtime)
            with src.open("rb") as inp:
                shutil.copyfileobj(inp, out, length=1 << 20)
            off += size
        rem = off % BLOCK_SIZE
        if rem:
            out.write(b"\x00" * (BLOCK_SIZE - rem))
            off += BLOCK_SIZE - rem
    os.replace(tmp_path, pack_path)
    return off


def build_packs(
    steam_root: Path,
    work_root: Path,
    out_root: Path,
    c3x_root: Path | None = None,
    enable_c3x: bool = True,
) -> None:
    if not steam_root.exists():
        raise RuntimeError(f"Steam root not found: {steam_root}")
    if not work_root.exists():
        raise RuntimeError(f"Work root not found: {work_root}")

    packs_dir = out_root / "packs"
    music_dir = out_root / "music"
    packs_dir.mkdir(parents=True, exist_ok=True)
    music_dir.mkdir(parents=True, exist_ok=True)

    core_items: list[tuple[str, Path]] = []
    scenario_items: list[tuple[str, Path]] = []
    mp3_items: list[tuple[str, Path]] = []
    bik_items: list[tuple[str, Path]] = []
    dir_entries: list[str] = []

    # 1. Include work/{Civ3Conquests.exe,jgl.dll,sound.dll}
    for name in WORK_FILES:
        src = work_root / name
        if not src.exists():
            raise RuntimeError(f"Missing required work file: {src}")
        core_items.append((f"work/{name}", src))

    # 1b. Include C3X runtime files under Conquests/C3X/ (when enabled)
    if enable_c3x:
        if c3x_root is None or not c3x_root.exists():
            raise RuntimeError(f"C3X root not found: {c3x_root}")
        dir_entries.append("Conquests/C3X")
        for name in C3X_ROOT_FILES:
            src = c3x_root / name
            if not src.exists():
                raise RuntimeError(f"Missing required C3X file: {src}")
            core_items.append((f"Conquests/C3X/{name}", src))
        tn_src = c3x_root / "source" / "trade_net_addresses.txt"
        if tn_src.exists():
            dir_entries.append("Conquests/C3X/source")
            core_items.append(("Conquests/C3X/source/trade_net_addresses.txt", tn_src))
        for sub in ("Text", "Art"):
            sub_root = c3x_root / sub
            if not sub_root.exists():
                raise RuntimeError(f"Missing required C3X dir: {sub_root}")
            for dp, dns, fns in os.walk(sub_root):
                dns.sort(key=lambda s: s.lower())
                fns.sort(key=lambda s: s.lower())
                rel_sub = norm_rel(os.path.relpath(dp, c3x_root))
                dir_entries.append(f"Conquests/C3X/{rel_sub}")
                for fn in fns:
                    core_items.append((f"Conquests/C3X/{rel_sub}/{fn}", Path(dp) / fn))
    else:
        schema_path = out_root / "c3x_config_schema.json"
        schema_path.write_text(
            json.dumps(
                {"enabled": False, "version": "none", "sections": [], "count": 0, "options": []},
                indent=2,
            ) + "\n",
            encoding="utf-8",
        )

    # 2. Walk Steam directory (read-only)
    for dp, dns, fns in os.walk(steam_root):
        dns.sort(key=lambda s: s.lower())
        fns.sort(key=lambda s: s.lower())

        rel_dir = norm_rel(os.path.relpath(dp, steam_root))
        if rel_dir == ".":
            rel_dir = ""
        dir_parts_low = tuple(p.lower() for p in rel_dir.split("/") if p)

        # Keep empty Conquests/Saves directory entry in manifest for saves overlay
        if dir_parts_low == ("conquests", "saves"):
            dir_entries.append(rel_dir)
            dns[:] = []
            continue

        if is_excluded_dir(dir_parts_low):
            dns[:] = []
            continue

        if rel_dir:
            dir_entries.append(rel_dir)

        for fn in fns:
            src = Path(dp) / fn
            rel_orig = f"{rel_dir}/{fn}" if rel_dir else fn
            low = rel_orig.lower()
            fn_low = fn.lower()
            ext = src.suffix.lower()

            if ext == ".bik":
                bik_items.append((rel_orig, src))
                continue
            if ext == ".mp3":
                mp3_items.append((rel_orig, src))
                continue

            if is_scenario_rel(low):
                scenario_items.append((rel_orig, src))
                continue

            # Exclude root / Conquests / PTW executables, DLLs, and Steam junk
            if not rel_dir and fn_low in SKIP_ROOT_FILES:
                continue
            if dir_parts_low == ("conquests",) and fn_low in SKIP_CONQUESTS_FILES:
                continue
            if ext in SKIP_EXTS:
                continue

            core_items.append((rel_orig, src))

    # Sort core items: boot-hot first, then deterministic lowercase path
    core_items.sort(key=lambda it: (boot_priority(it[0].lower()), it[0].lower()))
    scenario_items.sort(key=lambda it: it[0].lower())
    mp3_items.sort(key=lambda it: it[0].lower())
    bik_items.sort(key=lambda it: it[0].lower())

    files_map: dict[str, dict[str, Any]] = {}

    # Seed directory entries (including empty directories like Conquests/Saves)
    for d_orig in dir_entries:
        d_low = d_orig.lower()
        if d_low in files_map:
            if files_map[d_low]["is_dir"] != 1:
                raise RuntimeError(f"Dir/file collision on {d_orig!r}")
            continue
        files_map[d_low] = {
            "orig": d_orig,
            "pack": -1,
            "off": 0,
            "size": 0,
            "mtime": 0,
            "is_dir": 1,
        }

    # Verify 0 case-folding collisions BEFORE copying huge packs
    seen_case: dict[str, str] = {}
    for rel_orig, _ in core_items + scenario_items + mp3_items + bik_items:
        low = rel_orig.lower()
        if low in seen_case:
            raise RuntimeError(
                f"Case-folding collision: {rel_orig!r} vs {seen_case[low]!r}"
            )
        seen_case[low] = rel_orig

    print(
        f"Packing: {len(core_items)} core files, {len(scenario_items)} scenario files, "
        f"{len(mp3_items)} mp3 files, {len(bik_items)} bik files..."
    )
    sys.stdout.flush()

    core_path = packs_dir / "core.pack"
    scen_path = packs_dir / "scenarios.pack"
    core_size = write_pack(core_path, PACK_CORE, core_items, files_map)
    scen_size = write_pack(scen_path, PACK_SCENARIOS, scenario_items, files_map)

    # 3. Copy & probe MP3 music files
    music_map: dict[str, dict[str, Any]] = {}
    for idx, (rel_orig, src) in enumerate(mp3_items, start=1):
        st = src.stat()
        dst = music_dir / f"{idx}.mp3"
        if not dst.exists() or dst.stat().st_size != st.st_size:
            tmp = dst.with_suffix(".mp3.part")
            shutil.copy2(src, tmp)
            os.replace(tmp, dst)
        info = probe_media(src)
        fmt = info.get("format", {})
        astream = next(
            (s for s in info.get("streams", []) if s.get("codec_type") == "audio"),
            {},
        )
        dur_s = float(fmt.get("duration") or 0.0)
        rate = int(astream.get("sample_rate") or 0)
        ch = int(astream.get("channels") or 0)
        bitrate = int(astream.get("bit_rate") or fmt.get("bit_rate") or 0)
        url = f"/assets/music/{idx}.mp3"
        low = rel_orig.lower()
        music_map[low] = {
            "id": idx,
            "url": url,
            "real_size": int(st.st_size),
            "duration_ms": int(round(dur_s * 1000.0)),
            "rate": rate,
            "ch": ch,
            "bitrate": bitrate,
        }
        register_file_entry(files_map, rel_orig, -1, 0, int(st.st_size), int(st.st_mtime))

    # 4. Probe & deduplicate BIK videos by SHA-256 (16-char lowercase hex prefix)
    bik_probe_cache: dict[str, dict[str, Any]] = {}
    video_map: dict[str, dict[str, Any]] = {}
    for rel_orig, src in bik_items:
        st = src.stat()
        digest16 = sha256_file(src)[:16]
        if digest16 not in bik_probe_cache:
            info = probe_media(src)
            fmt = info.get("format", {})
            vstream = next(
                (s for s in info.get("streams", []) if s.get("codec_type") == "video"),
                {},
            )
            w = int(vstream.get("width") or 0)
            h = int(vstream.get("height") or 0)
            fps_num, fps_den = parse_ratio(
                vstream.get("avg_frame_rate") or vstream.get("r_frame_rate")
            )
            if fps_num <= 0:
                fps_num, fps_den = parse_ratio(vstream.get("r_frame_rate"))
            dur_s = float(fmt.get("duration") or 0.0)
            nb_frames = vstream.get("nb_frames")
            if nb_frames and str(nb_frames).isdigit():
                frames = int(nb_frames)
            else:
                frames = int(round(dur_s * fps_num / fps_den)) if fps_den else 0
            bik_probe_cache[digest16] = {
                "id": digest16,
                "url": f"/assets/video/{digest16}.webm",
                "w": w,
                "h": h,
                "fps_num": fps_num,
                "fps_den": fps_den,
                "frames": frames,
            }
        low = rel_orig.lower()
        video_map[low] = dict(bik_probe_cache[digest16])
        register_file_entry(files_map, rel_orig, -1, 0, int(st.st_size), int(st.st_mtime))

    # Build deterministic manifest hash over packs + sorted files/music/video metadata
    packs_list = [
        {
            "id": PACK_CORE,
            "url": "/assets/packs/core.pack",
            "block_size": BLOCK_SIZE,
            "size": core_size,
        },
        {
            "id": PACK_SCENARIOS,
            "url": "/assets/packs/scenarios.pack",
            "block_size": BLOCK_SIZE,
            "size": scen_size,
        },
    ]

    manifest_body = {
        "version": 1,
        "packs": packs_list,
        "files": dict(sorted(files_map.items())),
        "music": dict(sorted(music_map.items())),
        "video": dict(sorted(video_map.items())),
    }
    digest_hex = hashlib.sha256(
        json.dumps(manifest_body, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()

    manifest = {"version": 1, "sha256": digest_hex, **manifest_body}
    manifest_path = out_root / "manifest.json"
    tmp_manifest = manifest_path.with_suffix(".json.part")
    with tmp_manifest.open("w", encoding="utf-8") as f:
        json.dump(manifest, f, separators=(",", ":"))
    os.replace(tmp_manifest, manifest_path)

    print(f"Done!")
    print(f"  core.pack:      {core_size:,} bytes ({core_size / (1024 * 1024):.2f} MiB), {len(core_items)} files")
    print(f"  scenarios.pack: {scen_size:,} bytes ({scen_size / (1024 * 1024):.2f} MiB), {len(scenario_items)} files")
    print(f"  music/:         {len(music_map)} mp3 files")
    print(f"  video/:         {len(video_map)} bik paths -> {len(bik_probe_cache)} unique sha256_16 payloads")
    print(f"  files entries:  {len(files_map)} (dirs={sum(1 for v in files_map.values() if v['is_dir'])})")
    print(f"  manifest.json:  {manifest_path.stat().st_size:,} bytes, sha256={digest_hex[:16]}...")


def verify_packs(out_root: Path, steam_root: Path, enable_c3x: bool = True) -> int:
    manifest_path = out_root / "manifest.json"
    if not manifest_path.exists():
        print(f"FAIL: missing {manifest_path}", file=sys.stderr)
        return 1

    with manifest_path.open("r", encoding="utf-8") as f:
        m = json.load(f)

    assert m.get("version") == 1, f"bad version: {m.get('version')}"
    assert isinstance(m.get("sha256"), str) and len(m["sha256"]) == 64, "bad sha256"

    packs = {p["id"]: p for p in m["packs"]}
    core_path = out_root / "packs" / "core.pack"
    scen_path = out_root / "packs" / "scenarios.pack"
    assert core_path.exists() and core_path.stat().st_size == packs[PACK_CORE]["size"], "core.pack size mismatch"
    assert scen_path.exists() and scen_path.stat().st_size == packs[PACK_SCENARIOS]["size"], "scenarios.pack size mismatch"
    assert packs[PACK_CORE]["block_size"] == BLOCK_SIZE
    assert packs[PACK_SCENARIOS]["block_size"] == BLOCK_SIZE

    files = m["files"]
    # 1. Check 0 case collisions
    lowered = set()
    for k in files:
        lk = k.lower()
        assert k == lk, f"non-lowercase key: {k}"
        assert lk not in lowered, f"collision: {k}"
        lowered.add(lk)

    # 2. Check 3-tier presence
    has_conq_art = any(k.startswith("conquests/art/") and not v["is_dir"] for k, v in files.items())
    has_ptw_art = any(k.startswith("civ3ptw/art/") and not v["is_dir"] for k, v in files.items())
    has_base_art = any(k.startswith("art/") and not v["is_dir"] for k, v in files.items())
    assert has_conq_art, "missing conquests/art/*"
    assert has_ptw_art, "missing civ3ptw/art/*"
    assert has_base_art, "missing art/*"

    # 3. Check mixed-case lookup resolves
    probe_mixed = "Conquests/LSANS.TTF"
    assert probe_mixed.lower() in files, f"missing {probe_mixed}"
    assert files[probe_mixed.lower()]["orig"].lower() == probe_mixed.lower()

    # 4. Check pack separation
    for k, v in files.items():
        if v["is_dir"] or v["pack"] < 0:
            continue
        if v["pack"] == PACK_SCENARIOS:
            assert not k.startswith("work/"), f"boot file in scenarios.pack: {k}"
            assert k != "conquests/lsans.ttf", f"font in scenarios.pack: {k}"
            assert k != "conquests/conquests.biq", f"conquests.biq in scenarios.pack: {k}"
        if v["pack"] == PACK_CORE:
            assert not k.startswith("conquests/conquests/"), f"scenario file in core.pack: {k}"
            assert not k.startswith("conquests/scenarios/"), f"scenario file in core.pack: {k}"
            assert not k.startswith("scenarios/"), f"scenario file in core.pack: {k}"
        pinfo = packs[v["pack"]]
        assert 0 <= v["off"] <= pinfo["size"], f"bad off for {k}"
        assert v["off"] + v["size"] <= pinfo["size"], f"overflow for {k}"

    # 5. Byte spot-checks
    with core_path.open("rb") as cf:
        exe_ent = files["work/civ3conquests.exe"]
        assert exe_ent["pack"] == PACK_CORE
        cf.seek(exe_ent["off"])
        mz = cf.read(2)
        assert mz == b"MZ", f"work/Civ3Conquests.exe magic mismatch: {mz!r}"

        ttf_ent = files["conquests/lsans.ttf"]
        assert ttf_ent["pack"] == PACK_CORE
        assert ttf_ent["size"] == 59468, f"conquests/lsans.ttf size={ttf_ent['size']} != 59468"
        cf.seek(ttf_ent["off"])
        ttf_bytes = cf.read(ttf_ent["size"])
        orig_ttf = (steam_root / "Conquests" / "LSANS.TTF").read_bytes()
        assert ttf_bytes == orig_ttf, "conquests/lsans.ttf byte mismatch vs Steam"

    # 5b. C3X asset presence checks (when enabled)
    if enable_c3x:
        for req in (
            "conquests/c3x/default.c3x_config.ini",
            "conquests/c3x/text/c3x-labels.txt",
            "conquests/c3x/text/c3x-script.txt",
            "conquests/c3x/source/trade_net_addresses.txt",
        ):
            assert req in files and files[req]["pack"] == PACK_CORE, f"missing C3X asset in core.pack: {req}"
        c3x_art_count = sum(1 for k, v in files.items() if k.startswith("conquests/c3x/art/") and not v["is_dir"])
        assert c3x_art_count == 218, f"expected 218 C3X Art files, got {c3x_art_count}"
    else:
        schema_path = out_root / "c3x_config_schema.json"
        assert schema_path.exists(), f"missing disabled schema stub: {schema_path}"
        sdata = json.loads(schema_path.read_text(encoding="utf-8"))
        assert sdata.get("enabled") is False, f"expected enabled=false in {schema_path}"

    # 6. Check music & video counts
    music = m["music"]
    video = m["video"]
    assert len(music) == 54, f"expected 54 music entries, got {len(music)}"
    for k, mv in music.items():
        mp3_file = out_root / "music" / f"{mv['id']}.mp3"
        assert mp3_file.exists() and mp3_file.stat().st_size == mv["real_size"], f"music file mismatch: {mp3_file}"
        assert mv["duration_ms"] > 0 and mv["rate"] > 0 and mv["ch"] > 0, f"bad music probe for {k}: {mv}"

    assert len(video) == 10, f"expected 10 video entries, got {len(video)}"
    uniq_vids = {vv["url"] for vv in video.values()}
    assert len(uniq_vids) == 5, f"expected 5 unique video payloads, got {len(uniq_vids)}"
    for k, vv in video.items():
        assert vv["w"] > 0 and vv["h"] > 0 and vv["fps_num"] > 0 and vv["frames"] > 0, f"bad video probe for {k}: {vv}"

    print("VERIFY PASS:")
    print(f"  manifest sha256: {m['sha256']}")
    print(f"  core.pack:       {packs[PACK_CORE]['size']:,} bytes ({packs[PACK_CORE]['size'] / (1024*1024):.2f} MiB)")
    print(f"  scenarios.pack:  {packs[PACK_SCENARIOS]['size']:,} bytes ({packs[PACK_SCENARIOS]['size'] / (1024*1024):.2f} MiB)")
    print(f"  files:           {len(files)} entries (0 collisions, 3-tier art ok)")
    print(f"  music:           {len(music)} mp3 files verified")
    print(f"  video:           {len(video)} bik mappings -> {len(uniq_vids)} unique sha256_16 payloads")
    print(f"  spot-checks:     work/Civ3Conquests.exe='MZ' ({exe_ent['size']:,} B, off={exe_ent['off']}), conquests/lsans.ttf={ttf_ent['size']} B exact match (off={ttf_ent['off']})")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Pack Civ3 assets for WebAssembly VFS.")
    parser.add_argument("--verify", action="store_true", help="Verify existing web-assets output.")
    parser.add_argument("--steam-root", type=Path, default=DEFAULT_STEAM_ROOT)
    parser.add_argument("--work-root", type=Path, default=DEFAULT_WORK_ROOT)
    parser.add_argument("--c3x-root", type=Path, default=DEFAULT_C3X_ROOT)
    parser.add_argument("--no-c3x", action="store_true", help="Pack vanilla Civ 3 without C3X runtime files.")
    parser.add_argument("--out-root", type=Path, default=DEFAULT_OUT_ROOT)
    parser.add_argument("--ffprobe", type=Path, default=None, help="Path to ffprobe binary")
    args = parser.parse_args()

    global FFPROBE
    if args.ffprobe is not None:
        FFPROBE = args.ffprobe

    enable_c3x = not args.no_c3x
    if args.verify:
        return verify_packs(args.out_root, args.steam_root, enable_c3x=enable_c3x)
    build_packs(
        args.steam_root,
        args.work_root,
        args.out_root,
        c3x_root=args.c3x_root if enable_c3x else None,
        enable_c3x=enable_c3x,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
