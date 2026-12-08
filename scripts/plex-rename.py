#!/usr/bin/env python3
"""
plex-rename.py — Rename Plex media files + companion subtitles, update media_parts atomically.

Usage:
  python3 plex-rename.py                   # dry run (default, safe)
  python3 plex-rename.py --execute         # apply renames (Plex must be stopped)
  python3 plex-rename.py --section Movies  # limit to one section
  python3 plex-rename.py --limit 50        # spot-check first N renames

Plex MUST be stopped before --execute. The script enforces this.

Per video file:
  1. Verify source exists, target does not
  2. os.rename(from, to)                       — atomic on same filesystem
  3. UPDATE media_parts SET file=...           — updates Plex DB container path
  4. Rename any companion subtitle files       — .srt/.ass/.sub etc (no DB needed)

Anime section is excluded — regional/translated names need separate handling.
"""

import argparse
import json
import os
import sqlite3
import subprocess
import sys
import time
from collections import Counter
from pathlib import Path

# ── Config ────────────────────────────────────────────────────────────

PLAN_FILE = os.path.expanduser("~/maisie/data/rename_plan_final.json")

PLEX_DB = (
    "/opt/docker/plex/Library/Application Support/"
    "Plex Media Server/Plug-in Support/Databases/"
    "com.plexapp.plugins.library.db"
)

PLEX_CONTAINER = "plex"

HOST_PREFIX  = "/mnt/nas/plex-library/"
MEDIA_PREFIX = "/media/"

SUB_EXTS = {".srt", ".ass", ".ssa", ".sub", ".idx", ".sup", ".vtt"}

SKIP_SECTIONS = {"Anime"}

# ── Helpers ───────────────────────────────────────────────────────────

def host_to_container(path: str) -> str:
    return path.replace(HOST_PREFIX, MEDIA_PREFIX, 1)

def plex_is_running() -> bool:
    try:
        r = subprocess.run(
            ["docker", "inspect", "--format={{.State.Running}}", PLEX_CONTAINER],
            capture_output=True, text=True, timeout=10,
        )
        return r.stdout.strip() == "true"
    except Exception:
        return False

def find_companion_subs(from_path: str, to_path: str) -> list[tuple[str, str]]:
    """Return list of (from_sub, to_sub) for any subtitle files alongside from_path."""
    from_base = os.path.splitext(from_path)[0]
    to_base   = os.path.splitext(to_path)[0]
    dir_path  = os.path.dirname(from_path)
    from_name = os.path.basename(from_base)
    to_name   = os.path.basename(to_base)

    pairs = []
    try:
        for f in os.listdir(dir_path):
            ext = os.path.splitext(f)[1].lower()
            if ext not in SUB_EXTS:
                continue
            sub_base = os.path.splitext(f)[0]
            if sub_base == from_name or sub_base.startswith(from_name + "."):
                suffix   = sub_base[len(from_name):]
                new_name = to_name + suffix + ext
                pairs.append((
                    os.path.join(dir_path, f),
                    os.path.join(dir_path, new_name),
                ))
    except OSError:
        pass
    return pairs

def section_summary(plan: list) -> str:
    counts = Counter(r["section"] for r in plan)
    return ", ".join(f"{sec}: {n}" for sec, n in sorted(counts.items()))

# ── Main ──────────────────────────────────────────────────────────────

def main():
    parser = argparse.ArgumentParser(description="Rename Plex media + subs, update DB.")
    parser.add_argument("--execute", action="store_true",
                        help="Apply renames. Plex must be stopped. Default is dry run.")
    parser.add_argument("--section", metavar="NAME",
                        help="Limit to one section (e.g. 'Movies', 'TV Shows')")
    parser.add_argument("--limit", type=int, metavar="N",
                        help="Process at most N video renames (for spot-checking)")
    args = parser.parse_args()

    dry_run = not args.execute

    if not os.path.exists(PLAN_FILE):
        print(f"ERROR: Plan file not found: {PLAN_FILE}", file=sys.stderr)
        sys.exit(1)

    with open(PLAN_FILE) as f:
        plan = json.load(f)

    plan = [r for r in plan if r["section"] not in SKIP_SECTIONS]
    if args.section:
        plan = [r for r in plan if r["section"] == args.section]
    if args.limit:
        plan = plan[: args.limit]

    # Pre-compute companion subs
    sub_pairs: list[tuple[str, str]] = []
    for r in plan:
        sub_pairs.extend(find_companion_subs(r["from"], r["to"]))

    print(f"{'DRY RUN' if dry_run else 'EXECUTE'} — {len(plan)} video files, {len(sub_pairs)} subtitle files")
    print(f"Sections: {section_summary(plan)}")

    if dry_run:
        print("\nRun with --execute (and Plex stopped) to apply.\n")
    else:
        if plex_is_running():
            print(
                "\nERROR: Plex is still running.\n"
                f"  Stop it first:  docker stop {PLEX_CONTAINER}\n"
                f"  Restart after:  docker start {PLEX_CONTAINER}",
                file=sys.stderr,
            )
            sys.exit(1)
        print("Plex is stopped — proceeding.\n")

    db = sqlite3.connect(PLEX_DB)
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA busy_timeout=10000")

    ok_video  = 0
    ok_sub    = 0
    skipped   = 0
    db_misses = []
    errors    = []
    t_start   = time.monotonic()

    # ── Video renames ──────────────────────────────────────────────────
    for i, r in enumerate(plan):
        from_host = r["from"]
        to_host   = r["to"]

        if from_host == to_host:
            skipped += 1
            continue

        if not os.path.exists(from_host):
            errors.append(f"SOURCE MISSING:  {from_host}")
            continue
        if os.path.exists(to_host):
            errors.append(f"TARGET EXISTS:   {to_host}")
            continue

        from_container = host_to_container(from_host)
        to_container   = host_to_container(to_host)

        if dry_run:
            print(f"  [{r['section']}] {os.path.basename(from_host)}")
            print(f"          → {os.path.basename(to_host)}")
            ok_video += 1
            continue

        # 1. Rename on disk
        try:
            os.rename(from_host, to_host)
        except OSError as e:
            errors.append(f"RENAME FAILED:   {from_host}\n             {e}")
            continue

        # 2. Update Plex DB
        try:
            cur = db.execute(
                """UPDATE media_parts
                   SET file = ?,
                       updated_at = CAST(strftime('%s','now') AS INTEGER)
                   WHERE file = ? AND deleted_at IS NULL""",
                (to_container, from_container),
            )
            db.commit()
            if cur.rowcount == 0:
                db_misses.append(from_container)
        except sqlite3.Error as e:
            errors.append(f"DB UPDATE FAILED: {from_container}\n             {e}")

        ok_video += 1

        if ok_video % 500 == 0:
            elapsed = time.monotonic() - t_start
            pct = 100 * (i + 1) / len(plan)
            print(f"  [{pct:.0f}%] {ok_video} renamed in {elapsed:.1f}s...")

    # ── Subtitle renames ───────────────────────────────────────────────
    for from_sub, to_sub in sub_pairs:
        if not os.path.exists(from_sub):
            continue  # subtitle already gone or never existed
        if os.path.exists(to_sub):
            continue  # already renamed (e.g. from a previous partial run)

        if dry_run:
            print(f"  [sub] {os.path.basename(from_sub)}")
            print(f"          → {os.path.basename(to_sub)}")
            ok_sub += 1
            continue

        try:
            os.rename(from_sub, to_sub)
            ok_sub += 1
        except OSError as e:
            errors.append(f"SUB RENAME FAIL: {from_sub}\n             {e}")

    db.close()

    # ── Summary ────────────────────────────────────────────────────────
    elapsed = time.monotonic() - t_start
    print(f"\n{'─' * 60}")
    print(f"{'DRY RUN ' if dry_run else ''}Complete in {elapsed:.1f}s")
    print(f"  Video renamed:  {ok_video}")
    print(f"  Subs renamed:   {ok_sub}")
    print(f"  Skipped:        {skipped}")
    print(f"  Errors:         {len(errors)}")
    print(f"  DB misses:      {len(db_misses)}")

    if db_misses:
        print("\nDB misses (disk renamed, no matching media_parts row):")
        for m in db_misses[:20]:
            print(f"  {m}")
        if len(db_misses) > 20:
            print(f"  ... and {len(db_misses) - 20} more")

    if errors:
        print("\nErrors:")
        for e in errors[:20]:
            print(f"  {e}")
        if len(errors) > 20:
            print(f"  ... and {len(errors) - 20} more")

    if not dry_run and ok_video > 0:
        print(
            f"\nNext steps:\n"
            f"  1. Start Plex:   docker start {PLEX_CONTAINER}\n"
            f"  2. Plex UI → each affected library → ⋯ → Refresh All Metadata\n"
            f"     or: curl -X POST 'http://localhost:32400/library/sections/all/refresh"
            f"?X-Plex-Token=$PLEX_TOKEN'"
        )


if __name__ == "__main__":
    main()
