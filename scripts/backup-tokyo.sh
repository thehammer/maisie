#!/bin/bash
# backup-tokyo.sh — nightly backup of Tokyo service configs to Sapporo
# Runs on Tokyo via cron. Backs up /opt/docker (arr configs/DBs) and
# maisie stack config. Media lives on Sapporo already, not backed up here.
#
# Install:
#   sudo cp scripts/backup-tokyo.sh /usr/local/bin/backup-tokyo.sh
#   sudo chmod +x /usr/local/bin/backup-tokyo.sh
#   crontab -e
#   Add: 0 4 * * * /usr/local/bin/backup-tokyo.sh >> /var/log/backup-tokyo.log 2>&1

set -euo pipefail

BACKUP_ROOT="/mnt/nas/shared/backups/tokyo"
DATE=$(date +%Y-%m-%d)
BACKUP_DIR="$BACKUP_ROOT/$DATE"
LATEST_LINK="$BACKUP_ROOT/latest"
LOG_PREFIX="[backup-tokyo]"

echo "$LOG_PREFIX Starting backup — $DATE"

# rsync exits 24 when a source file vanishes mid-transfer — e.g. one of the
# *arr services checkpointing its sqlite -wal/-shm files while the backup is
# reading /opt/docker. Harmless and expected for live services, but under
# set -e it was silently aborting the ENTIRE script right after the very
# first rsync call — confirmed 2026-10-01 this had been happening on roughly
# half of all nightly runs for three weeks, meaning maisie/, docker/, and
# shepherd/ were never backed up and rotation never ran on those nights.
# Treat exit 24 as success; anything else is a real failure.
run_rsync() {
  local code=0
  # Throttled and low priority (2026-11-18): the unthrottled rsync of /opt/docker saturated Tokyo's
  # single spinning disk for ~2 h each night (57 MB/s of small reads; Docker's healthcheck failed
  # during it). --bwlimit is in KB/s (~20 MB/s). nice/ionice help a little; mq-deadline ignores ionice.
  nice -n 19 ionice -c3 rsync --bwlimit=20000 "$@" || code=$?
  if [ "$code" -eq 24 ]; then
    echo "$LOG_PREFIX   (rsync: source file(s) vanished mid-transfer — harmless, continuing)"
    return 0
  fi
  return "$code"
}

# ── Preflight ──────────────────────────────────────────────────────────────

if ! mountpoint -q /mnt/nas/shared; then
  echo "$LOG_PREFIX ERROR: /mnt/nas/shared not mounted, aborting"
  exit 1
fi

mkdir -p "$BACKUP_DIR"

# The backup contains .env files and service configs (API keys, broker passwords) and rsync -a
# keeps their original modes. Keep the backup tree owner-only so other users of the shared NAS
# folder cannot traverse into it; 0700 on the directories blocks access to everything beneath.
chmod 700 "$BACKUP_ROOT" "$BACKUP_DIR"

# ── /opt/docker — arr service configs and databases ───────────────────────
# Excludes large/reconstructable dirs: transcoding cache, logs, crash reports

echo "$LOG_PREFIX Backing up /opt/docker..."
run_rsync -a --delete \
  --exclude='*/logs/' \
  --exclude='*/Logs/' \
  --exclude='*/crash-reports/' \
  --exclude='*/Cache/PhotoTranscoder/' \
  --exclude='*/MediaCover/' \
  --exclude='plex/Library/Application Support/Plex Media Server/Cache/' \
  --exclude='plex/Library/Application Support/Plex Media Server/Crash Reports/' \
  --exclude='plex/Library/Application Support/Plex Media Server/Logs/' \
  --exclude='plex/Library/Application Support/Plex Media Server/Metadata/' \
  --exclude='transmission/data/' \
  --exclude='transmission/data.old-local/' \
  /opt/docker/ "$BACKUP_DIR/opt-docker/"
# transmission/data.old-local/ excluded (2026-11-20): the pre-NAS-move local copy of Transmission's
# downloads (~130 GB) was being copied into every nightly backup (145 GB x3 nights on the NAS) and
# stretched the backup to ~5 h. transmission/data/ is now a NAS mount and is excluded as well.
# Metadata/ excluded (2026-09-09): hundreds of thousands of tiny per-item
# bundle files (posters, thumbnails, contents.db) — copying it over NFS
# with rsync (one round-trip per file) was projected at 36+ hours. It's
# backed up separately and weekly instead, as a single streamed tar —
# see backup-tokyo-plex-metadata.sh.

echo "$LOG_PREFIX /opt/docker done ($(du -sh "$BACKUP_DIR/opt-docker/" | cut -f1))"

# ── ~/maisie — compose file, .env, config ─────────────────────────────────

echo "$LOG_PREFIX Backing up maisie config..."
run_rsync -a --delete \
  --exclude='node_modules/' \
  --exclude='data/' \
  --exclude='.git/' \
  /home/hammer/maisie/ "$BACKUP_DIR/maisie/"

echo "$LOG_PREFIX maisie done"

# ── ~/docker — arr docker-compose ─────────────────────────────────────────

if [ -d /home/hammer/docker ]; then
  echo "$LOG_PREFIX Backing up arr docker-compose..."
  run_rsync -a --delete \
    /home/hammer/docker/ "$BACKUP_DIR/docker/"
  echo "$LOG_PREFIX arr compose done"
fi

# ── /opt/shepherd — shepherd code and config (its queue DB is a Docker volume, see databases step) ──────────────────────────

if [ -d /opt/shepherd ]; then
  echo "$LOG_PREFIX Backing up shepherd..."
  run_rsync -a --delete \
    --exclude='node_modules/' \
    /opt/shepherd/ "$BACKUP_DIR/shepherd/"
  echo "$LOG_PREFIX shepherd done"
fi

# ── Databases outside /opt/docker — maisie.db, shepherd.db, AdGuard config ───
# (consistent SQLite online backups; see backup-tokyo-databases.sh)

echo "$LOG_PREFIX Backing up databases..."
/usr/local/bin/backup-tokyo-databases.sh "$BACKUP_DIR" || echo "$LOG_PREFIX WARNING: database backup reported a problem (see above)"

# ── HomeKit Protect pairings (Docker volume) ──────────────────────────────
# Losing it means re-pairing the HomeKit bridge and rebuilding every Apple Home room and automation.

HK_DATA=/var/lib/docker/volumes/maisie_homekit-protect-data/_data
if [ -d "$HK_DATA" ]; then
  echo "$LOG_PREFIX Backing up homekit-protect data..."
  run_rsync -a --delete "$HK_DATA/" "$BACKUP_DIR/homekit-protect-data/"
  echo "$LOG_PREFIX homekit-protect done"
fi

# ── Rotate — keep 14 days ─────────────────────────────────────────────────

echo "$LOG_PREFIX Rotating old backups (keeping 14 days)..."
find "$BACKUP_ROOT" -maxdepth 1 -type d -name '????-??-??' | \
  sort | head -n -14 | xargs -r rm -rf

# ── Update latest symlink ─────────────────────────────────────────────────

ln -sfn "$BACKUP_DIR" "$LATEST_LINK"

TOTAL=$(du -sh "$BACKUP_DIR" | cut -f1)
echo "$LOG_PREFIX Backup complete — $TOTAL at $BACKUP_DIR"
