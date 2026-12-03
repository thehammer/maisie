#!/usr/bin/env python3
"""Translate Plex "Deleting media item N" log lines into show / episode / movie names.

Plex logs only the numeric media_items.id when it deletes something, and once the
item is gone the live database can no longer say what it was. This tool resolves the
ids against a database SNAPSHOT taken before the deletions (the nightly
backups/tokyo/plex-db copy, or the pre-maintenance copy). The snapshot is opened
read-only and never modified.

Run on Tokyo (python3 and sqlite3 are installed there):

  ssh tokyo 'python3 - --snapshot /mnt/nas/shared/backups/tokyo/plex-db/<snapshot>.db' \
      < scripts/tokyo/plex-delete-names.py

Options:
  --snapshot PATH   Plex library DB snapshot (default: newest *.db* in the plex-db backup dir)
  --log PATH        Plex log (repeatable). Default: the live "Plex Media Server.log"
  --since "HH:MM"   only lines at/after this local Plex time today (Plex logs in the container's TZ)
  --episodes        also list every episode, not just a per-show summary
"""
import argparse, collections, glob, os, re, sqlite3, sys

BACKUP_DIR = "/mnt/nas/shared/backups/tokyo/plex-db"
LIVE_LOG = "/opt/docker/plex/Library/Application Support/Plex Media Server/Logs/Plex Media Server.log"
LINE = re.compile(r"^(\w{3} \d{2}, \d{4}) (\d{2}:\d{2}:\d{2})\.\d+ .*?Deleting media item (\d+)")


def newest_snapshot():
    cands = [p for p in glob.glob(os.path.join(BACKUP_DIR, "*")) if os.path.isfile(p)]
    if not cands:
        sys.exit("no snapshot found in %s; pass --snapshot" % BACKUP_DIR)
    return max(cands, key=os.path.getmtime)


def load_names(snapshot, ids):
    # immutable=1 so sqlite never writes a journal next to the backup
    db = sqlite3.connect("file:%s?mode=ro&immutable=1" % snapshot, uri=True)
    db.text_factory = lambda b: b.decode("utf-8", "replace")
    names = {}
    q = """
      SELECT mi.id, md.metadata_type, md.title, md.year, md."index",
             p.title, p."index", g.title, g.year
      FROM media_items mi
      JOIN metadata_items md ON md.id = mi.metadata_item_id
      LEFT JOIN metadata_items p ON p.id = md.parent_id
      LEFT JOIN metadata_items g ON g.id = p.parent_id
      WHERE mi.id = ?"""
    for i in ids:
        row = db.execute(q, (i,)).fetchone()
        if not row:
            names[i] = None
            continue
        _, mtype, title, year, idx, ptitle, pidx, gtitle, gyear = row
        if mtype == 4:  # episode: show / season / episode
            show = "%s (%s)" % (gtitle, gyear) if gyear and "(" not in (gtitle or "") else (gtitle or "?")
            names[i] = (show, "S%02dE%02d %s" % (pidx or 0, idx or 0, title or ""))
        elif mtype == 1:  # movie
            names[i] = ("[movie] %s" % title + (" (%s)" % year if year else ""), None)
        else:
            names[i] = ("[type %s] %s" % (mtype, title), None)
    return names


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--snapshot")
    ap.add_argument("--log", action="append")
    ap.add_argument("--since")
    ap.add_argument("--episodes", action="store_true")
    a = ap.parse_args()

    snapshot = a.snapshot or newest_snapshot()
    logs = a.log or [LIVE_LOG]
    hits = []  # (date, time, id)
    for lg in logs:
        with open(lg, errors="replace") as f:
            for line in f:
                m = LINE.match(line)
                if m:
                    hits.append((m.group(1), m.group(2), int(m.group(3))))
    if a.since:
        hits = [h for h in hits if h[1][:5] >= a.since]
    seen = {}
    for d, t, i in hits:  # Plex logs the same id more than once (request + cleanup pass)
        seen.setdefault(i, (d, t))
    names = load_names(snapshot, list(seen))

    shows = collections.OrderedDict()
    unknown = []
    for i, (d, t) in seen.items():
        n = names[i]
        if n is None:
            unknown.append(i)
            continue
        show, ep = n
        s = shows.setdefault(show, {"n": 0, "first": t, "last": t, "eps": []})
        s["n"] += 1
        s["last"] = max(s["last"], t)
        s["first"] = min(s["first"], t)
        if ep:
            s["eps"].append(ep)

    print("snapshot: %s" % snapshot)
    print("delete lines: %d | distinct items: %d | titles: %d | unresolved ids: %d"
          % (len(hits), len(seen), len(shows), len(unknown)))
    for show, s in sorted(shows.items(), key=lambda kv: -kv[1]["n"]):
        print("  %4d  %-50s %s-%s" % (s["n"], show[:50], s["first"][:5], s["last"][:5]))
        if a.episodes:
            for e in sorted(s["eps"]):
                print("          %s" % e)
    if unknown:
        print("unresolved (added after the snapshot, or not a media item): %s" % unknown[:20])


if __name__ == "__main__":
    main()
