#!/bin/bash
# backup-tokyo-databases.sh — consistent copies of the databases that the plain
# rsync in backup-tokyo.sh cannot safely cover, plus the AdGuard config volume.
#
# Called by backup-tokyo.sh as: backup-tokyo-databases.sh <backup-dir>
# (also safe to run standalone: defaults to today's directory).
#
# Why this exists (2026-11-15): maisie.db (library channels, usage log, agent
# memory) was excluded from the nightly backup via `--exclude=data/`, and
# Shepherd's queue DB lives in a Docker volume outside /opt/shepherd, so neither
# was ever backed up. SQLite files are copied with the online backup API (safe
# while the apps are writing; a plain rsync of a live WAL database can be torn)
# and verified with PRAGMA integrity_check. Each step is independent: one failure
# is reported but does not stop the others. Exit status is non-zero if any failed.

set -uo pipefail

BACKUP_ROOT="/mnt/nas/shared/backups/tokyo"
BACKUP_DIR="${1:-$BACKUP_ROOT/$(date +%Y-%m-%d)}"
OUT="$BACKUP_DIR/databases"
LOG_PREFIX="[backup-tokyo-db]"
FAILED=0

mkdir -p "$OUT" || { echo "$LOG_PREFIX ERROR: cannot create $OUT"; exit 1; }

sqlite_backup() {   # sqlite_backup <label> <source.db> <dest.db>
  local label="$1" src="$2" dst="$3"
  if [ ! -f "$src" ]; then echo "$LOG_PREFIX WARN: $label: $src not found, skipping"; FAILED=1; return; fi
  python3 - "$src" "$dst" <<'PY'
import sqlite3, sys, os
src, dst = sys.argv[1], sys.argv[2]
tmp = dst + ".partial"
if os.path.exists(tmp): os.remove(tmp)
s = sqlite3.connect("file:%s?mode=ro" % src, uri=True, timeout=60)
d = sqlite3.connect(tmp)
s.backup(d)
d.execute("PRAGMA journal_mode=DELETE")  # a self-contained single file, no -wal/-shm siblings
d.close(); s.close()
c = sqlite3.connect("file:%s?mode=ro" % tmp, uri=True)
ok = c.execute("PRAGMA integrity_check").fetchone()[0]
c.close()
if ok != "ok":
    print("integrity_check failed: %s" % ok); os.remove(tmp); sys.exit(2)
os.replace(tmp, dst)
print("%d bytes, integrity ok" % os.path.getsize(dst))
PY
  local rc=$?
  if [ $rc -eq 0 ]; then echo "$LOG_PREFIX $label: done"; else echo "$LOG_PREFIX ERROR: $label failed (rc=$rc)"; FAILED=1; fi
}

echo "$LOG_PREFIX Starting database backup -> $OUT"

sqlite_backup "maisie.db"  /home/hammer/maisie/data/maisie.db "$OUT/maisie.db"
sqlite_backup "shepherd.db" /var/lib/docker/volumes/shepherd_shepherd-db/_data/shepherd.db "$OUT/shepherd.db"

# AdGuard Home configuration (Docker volume) — small; plain copy is fine.
ADG=/var/lib/docker/volumes/maisie_adguard-conf/_data
if [ -d "$ADG" ]; then
  mkdir -p "$OUT/adguard-conf"
  if rsync -a --delete "$ADG/" "$OUT/adguard-conf/"; then
    echo "$LOG_PREFIX adguard-conf: done ($(find "$OUT/adguard-conf" -type f | wc -l) files)"
  else
    echo "$LOG_PREFIX ERROR: adguard-conf copy failed"; FAILED=1
  fi
fi

exit $FAILED
