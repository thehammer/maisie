#!/usr/bin/env python3
"""
Bulk convert Calibre library EPUB books to AZW3.

Runs inside the Calibre Docker container. For each book with an EPUB
format but no AZW3, runs ebook-convert and adds the AZW3 back to the
library via calibredb. Idempotent — safe to re-run.

Usage (on Tokyo):
  docker cp scripts/calibre-bulk-convert-azw3.py calibre:/tmp/
  docker exec -d calibre python3 /tmp/calibre-bulk-convert-azw3.py

Or kicked off via scripts/calibre-bulk-convert-kickoff.sh.
"""
import json
import os
import subprocess
import sys
import time

LIB = os.environ.get("CALIBRE_LIBRARY_PATH", "/config/Calibre Library")
LOG = "/tmp/calibre-bulk-convert.log"


def log(msg: str) -> None:
    line = f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {msg}"
    print(line, flush=True)
    with open(LOG, "a") as f:
        f.write(line + "\n")


def list_books():
    proc = subprocess.run(
        ["calibredb", "list", "--fields=id,formats", "--for-machine", "--library-path", LIB],
        capture_output=True,
        text=True,
        check=True,
    )
    return json.loads(proc.stdout)


def main():
    # Truncate log
    open(LOG, "w").close()

    books = list_books()
    todo = []
    for b in books:
        fmts = b.get("formats", [])
        epub = next((f for f in fmts if f.lower().endswith(".epub")), None)
        has_azw3 = any(f.lower().endswith(".azw3") for f in fmts)
        if epub and not has_azw3:
            todo.append((b["id"], epub))

    log(f"Library has {len(books)} books; {len(todo)} need AZW3 conversion")

    ok = 0
    fail = 0
    t_start = time.time()

    for i, (bid, epub) in enumerate(todo, 1):
        tmp = f"/tmp/maisie-convert-{bid}.azw3"
        basename = os.path.basename(epub)
        t0 = time.time()

        # Convert
        r = subprocess.run(
            ["ebook-convert", epub, tmp],
            capture_output=True,
            text=True,
            timeout=300,
        )
        if r.returncode != 0:
            log(f"[{i}/{len(todo)}] #{bid} {basename}: ✗ convert failed ({r.stderr.strip()[:200]})")
            fail += 1
            continue

        # Add format to library
        r = subprocess.run(
            ["calibredb", "add_format", "--dont-replace", str(bid), tmp, "--library-path", LIB],
            capture_output=True,
            text=True,
        )
        subprocess.run(["rm", "-f", tmp])

        dt = time.time() - t0
        if r.returncode == 0:
            log(f"[{i}/{len(todo)}] #{bid} {basename}: ✓ {dt:.1f}s")
            ok += 1
        else:
            log(f"[{i}/{len(todo)}] #{bid} {basename}: ✗ add_format failed ({r.stderr.strip()[:200]})")
            fail += 1

        # Periodic progress summary
        if i % 25 == 0:
            elapsed = time.time() - t_start
            rate = i / elapsed if elapsed > 0 else 0
            remaining = (len(todo) - i) / rate if rate > 0 else 0
            log(f"  --- Progress: {i}/{len(todo)} done, {ok} ok, {fail} fail, ~{remaining/60:.1f}m remaining")

    elapsed = time.time() - t_start
    log(f"Finished: {ok} converted, {fail} failed, {elapsed/60:.1f}m elapsed")
    sys.exit(0 if fail == 0 else 1)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        log("Interrupted")
        sys.exit(130)
    except Exception as e:
        log(f"FATAL: {e}")
        sys.exit(1)
