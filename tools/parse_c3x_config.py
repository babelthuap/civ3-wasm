#!/usr/bin/env python3
"""Parse C3X default.c3x_config.ini into a complete JSON schema for the web UI."""
import argparse
import json
import os
import re
import sys

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_INI = os.path.join(REPO_ROOT, "work", "c3x", "default.c3x_config.ini")
DEFAULT_OUT_JSON = os.path.join(REPO_ROOT, "web-assets", "c3x_config_schema.json")

ENUM_OPTIONS = {
    "draw_lines_using_gdi_plus": ["never", "wine", "always"],
    "double_minimap_size": ["never", "high-def", "always"],
    "unit_cycle_search_criteria": ["standard", "similar-near-start", "similar-near-destination"],
    "combat_win_rate_display_mode": ["off", "compact", "detailed"],
    "pollution_spawn_effect": ["standard", "reduce-population", "reduce-population-and-pollute-tile"],
    "land_retreat_rules": ["standard", "none", "all-units", "if-faster", "if-not-slower", "if-fast-and-not-slower"],
    "sea_retreat_rules": ["standard", "none", "all-units", "if-faster", "if-not-slower", "if-fast-and-not-slower"],
    "city_center_food_yield": ["standard", "including-resource", "underlying-tile"],
    "work_area_limit": ["none", "cultural", "cultural-min-2", "cultural-or-adjacent"],
    "override_no_ai_patrol": ["zero", "one", "none"],
    "override_barbarian_activity_level_for_scenario_maps": [
        "none", "No Barbarians", "Sedentary", "Roaming", "Restless", "Raging", "Random"
    ],
    "day_night_cycle_mode": ["off", "timer", "user-time", "every-turn", "specified"],
    "seasonal_cycle_mode": ["off", "timer", "user-season", "every-turn", "on-day-night-hour", "specified"],
    "pinned_season_for_seasonal_cycle": ["spring", "summer", "fall", "winter"],
    "distribution_hub_yield_division_mode": ["flat", "scale-by-city-count"],
    "ai_distribution_hub_build_strategy": ["auto", "by-city-count"],
    "ai_auto_build_great_wall_strategy": ["all-borders", "other-civ-bordered-only"],
}


def parse_ini(path):
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        lines = f.read().splitlines()

    sections = []
    options = []
    current_section = "GENERAL"
    pending_comments = []

    i = 0
    while i < len(lines):
        raw = lines[i]
        s = raw.strip()
        i += 1

        # Section banner like [=== CONVENIENCE FEATURES ===]
        msec = re.match(r"^\[===\s*(.+?)\s*===\]$", s)
        if msec:
            name = msec.group(1).strip()
            if (
                not re.fullmatch(r"=+", name)
                and "C3X RELEASE" not in name.upper()
                and "NOTE" not in name.upper()
            ):
                current_section = name
                if current_section not in sections:
                    sections.append(current_section)
            pending_comments = []
            continue

        # Ignore decorative bracket header lines
        if s.startswith("[") and s.endswith("]"):
            pending_comments = []
            continue

        if not s:
            pending_comments = []
            continue

        if s.startswith(";"):
            pending_comments.append(s[1:].strip())
            continue

        m = re.match(r"^([a-zA-Z0-9_]+)\s*=\s*(.*)$", s)
        if not m:
            continue

        key = m.group(1)
        val_raw = m.group(2).strip()

        # Handle multiline list values: key = [ ... ]
        if val_raw.startswith("[") and "]" not in val_raw:
            buf = [val_raw]
            while i < len(lines):
                nxt = lines[i]
                i += 1
                buf.append(nxt.strip())
                if "]" in nxt:
                    break
            val_raw = "\n".join(buf)

        # Strip inline comment only when outside quotes and not a list
        desc = "\n".join(pending_comments).strip()
        pending_comments = []

        if key in ENUM_OPTIONS:
            opt_type = "enum"
            default_val = val_raw.strip()
            choices = ENUM_OPTIONS[key]
        elif val_raw in ("true", "false"):
            opt_type = "bool"
            default_val = (val_raw == "true")
            choices = None
        elif val_raw.startswith("[") and val_raw.endswith("]"):
            opt_type = "list"
            default_val = val_raw
            choices = None
        elif val_raw.startswith('"') and val_raw.endswith('"'):
            opt_type = "string"
            default_val = val_raw[1:-1]
            choices = None
        elif re.match(r"^-?\d+$", val_raw):
            opt_type = "int"
            default_val = int(val_raw)
            choices = None
        elif re.match(r"^-?\d+\.\d+$", val_raw):
            opt_type = "float"
            default_val = float(val_raw)
            choices = None
        else:
            opt_type = "string"
            default_val = val_raw
            choices = None

        entry = {
            "key": key,
            "section": current_section,
            "type": opt_type,
            "default": default_val,
            "rawDefault": val_raw,
            "description": desc,
        }
        if choices is not None:
            entry["choices"] = choices
        options.append(entry)

    # Cross-check against raw key= line count outside multiline lists
    raw_keys = []
    in_list = False
    for raw in lines:
        s = raw.strip()
        if in_list:
            if "]" in s:
                in_list = False
            continue
        if not s or s.startswith(";") or s.startswith("["):
            continue
        m = re.match(r"^([a-zA-Z0-9_]+)\s*=\s*(.*)$", s)
        if m:
            raw_keys.append(m.group(1))
            if m.group(2).strip().startswith("[") and "]" not in m.group(2):
                in_list = True

    if len(options) != len(raw_keys):
        print(f"ERROR: parsed {len(options)} options but found {len(raw_keys)} raw keys!", file=sys.stderr)
        sys.exit(1)

    # Detect duplicate keys just in case
    seen = {}
    for o in options:
        seen[o["key"]] = seen.get(o["key"], 0) + 1
    dups = {k: v for k, v in seen.items() if v > 1}

    return {
        "enabled": True,
        "version": "R28",
        "source": "default.c3x_config.ini",
        "sections": sections,
        "count": len(options),
        "duplicates": dups,
        "options": options,
    }


def main():
    ap = argparse.ArgumentParser(description="Parse C3X default.c3x_config.ini into JSON schema.")
    ap.add_argument("--input", default=DEFAULT_INI, help="Path to default.c3x_config.ini")
    ap.add_argument("--output", default=DEFAULT_OUT_JSON, help="Path to output JSON schema")
    args = ap.parse_args()

    schema = parse_ini(args.input)
    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)
    with open(args.output, "w", encoding="utf-8", newline="\n") as f:
        json.dump(schema, f, indent=2)
    counts = {}
    for o in schema["options"]:
        counts[o["type"]] = counts.get(o["type"], 0) + 1
    print(f"Wrote {args.output}: {schema['count']} options across {len(schema['sections'])} sections")
    print("Types:", counts)
    print("Sections:", schema["sections"])
    if schema["duplicates"]:
        print("Duplicates:", schema["duplicates"])


if __name__ == "__main__":
    main()
