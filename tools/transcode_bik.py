#!/usr/bin/env python3
"""Transcode Civilization III: Conquests .bik movies to deduplicated WebM (VP9+Opus).

Strictly read-only on the game install directory.
Outputs <sha256_first16_hex_lowercase>.webm under web-assets/video/.
"""

import argparse
import hashlib
import os
import shutil
import subprocess
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_GAME_ROOT = REPO_ROOT / "game"
DEFAULT_OUT_DIR = REPO_ROOT / "web-assets" / "video"
FFMPEG = Path(os.environ.get("FFMPEG") or shutil.which("ffmpeg") or "ffmpeg")
FFPROBE = Path(os.environ.get("FFPROBE") or shutil.which("ffprobe") or "ffprobe")

INTRO_REL_PATHS = [
    os.path.join("intro.bik"),
    os.path.join("Conquests", "Art", "Movies", "Conquests.bik"),
]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest().lower()


def discover_biks(game_root: Path) -> dict[str, list[Path]]:
    """Return mapping sha256_hex -> list of matching .bik paths (sorted)."""
    groups: dict[str, list[Path]] = {}
    for p in sorted(game_root.rglob("*")):
        if p.is_file() and p.suffix.lower() == ".bik":
            digest = sha256_file(p)
            groups.setdefault(digest, []).append(p)
    return groups


def probe_video(path: Path) -> str:
    if not FFPROBE.exists():
        return "(ffprobe missing)"
    cmd = [
        str(FFPROBE),
        "-v",
        "error",
        "-show_entries",
        "format=duration,size:stream=codec_type,codec_name,width,height,r_frame_rate,nb_frames",
        "-of",
        "default=noprint_wrappers=1",
        str(path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        return f"(ffprobe error: {res.stderr.strip()})"
    return res.stdout.strip().replace("\n", " | ")


def transcode_one(src: Path, dst: Path, force: bool = False) -> None:
    if dst.exists() and not force:
        size = dst.stat().st_size
        print(f"[skip] {dst.name} already exists ({size:,} bytes) <- {src}")
        return

    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_suffix(".webm.part")
    if tmp.exists():
        tmp.unlink()

    cmd = [
        str(FFMPEG),
        "-y",
        "-hide_banner",
        "-loglevel",
        "warning",
        "-i",
        str(src),
        "-c:v",
        "libvpx-vp9",
        "-crf",
        "32",
        "-b:v",
        "0",
        "-deadline",
        "good",
        "-cpu-used",
        "4",
        "-row-mt",
        "1",
        "-threads",
        "6",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "libopus",
        "-b:a",
        "96k",
        "-f",
        "webm",
        str(tmp),
    ]
    print(f"[encode] {src} -> {dst.name} ...")
    sys.stdout.flush()
    res = subprocess.run(cmd)
    if res.returncode != 0:
        if tmp.exists():
            tmp.unlink()
        raise RuntimeError(f"ffmpeg failed ({res.returncode}) on {src}")

    os.replace(tmp, dst)
    size = dst.stat().st_size
    print(f"[done] {dst.name}: {size:,} bytes ({size / (1024 * 1024):.2f} MiB)")
    print(f"       {probe_video(dst)}")
    sys.stdout.flush()


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Transcode Civ3 .bik files to deduplicated WebM (VP9+Opus)."
    )
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument(
        "--intro-only",
        action="store_true",
        help="Transcode only intro.bik and Conquests\\Art\\Movies\\Conquests.bik",
    )
    mode.add_argument(
        "--all",
        action="store_true",
        help="Transcode all unique .bik payloads under --game-root",
    )
    parser.add_argument("--force", action="store_true", help="Overwrite existing .webm files")
    parser.add_argument("--game-root", type=Path, default=DEFAULT_GAME_ROOT)
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    parser.add_argument("--ffmpeg", type=Path, default=None, help="Path to ffmpeg binary")
    parser.add_argument("--ffprobe", type=Path, default=None, help="Path to ffprobe binary")
    args = parser.parse_args()

    global FFMPEG, FFPROBE
    if args.ffmpeg is not None:
        FFMPEG = args.ffmpeg
    if args.ffprobe is not None:
        FFPROBE = args.ffprobe
    elif args.ffmpeg is not None:
        cand = args.ffmpeg.with_name("ffprobe.exe" if os.name == "nt" else "ffprobe")
        if cand.exists():
            FFPROBE = cand

    if not FFMPEG.exists() and shutil.which(str(FFMPEG)) is None:
        print(f"ERROR: ffmpeg not found ({FFMPEG}). Install ffmpeg and ensure it is on PATH, or pass --ffmpeg.", file=sys.stderr)
        return 1
    if not args.game_root.exists():
        print(f"ERROR: game root not found at {args.game_root}", file=sys.stderr)
        return 1

    groups = discover_biks(args.game_root)
    total_files = sum(len(v) for v in groups.values())
    print(f"Found {total_files} .bik files -> {len(groups)} unique SHA-256 payloads.")

    if args.intro_only:
        wanted_norm = {
            os.path.normcase(os.path.normpath(str(args.game_root / rel)))
            for rel in INTRO_REL_PATHS
        }
        selected: dict[str, list[Path]] = {}
        for digest, paths in groups.items():
            if any(os.path.normcase(os.path.normpath(str(p))) in wanted_norm for p in paths):
                selected[digest] = paths
        if not selected:
            print("ERROR: no matching intro .bik files found!", file=sys.stderr)
            return 1
    else:
        selected = groups

    for digest, paths in sorted(selected.items(), key=lambda kv: str(kv[1][0])):
        sha16 = digest[:16]
        src = paths[0]
        dst = args.out_dir / f"{sha16}.webm"
        rel_list = [str(p.relative_to(args.game_root)) for p in paths]
        print(f"\nPayload {sha16} ({len(paths)} file(s)): {', '.join(rel_list)}")
        transcode_one(src, dst, force=args.force)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
