#!/bin/bash
# backup-tokyo-plex-metadata.sh — weekly full-fidelity backup of Plex's
# Metadata bundle tree (posters, thumbnails, per-item contents.db).
#
# Deliberately split out of backup-tokyo.sh (2026-09-09): that directory
# holds ~700k+ tiny files, and rsync does one NFS round-trip per file —
# copying it that way was projected at 36+ hours. Streaming a single tar
# archive straight onto the NFS mount instead turns thousands of discrete
# NFS operations into one sequential write, which NFS handles fine (the
# same way Plex already streams multi-GB media files over this mount).
# First real run: ~176G in well under an hour.
#
# Runs weekly, not nightly — this is cache (regenerable from metadata
# providers via a Plex rescan), doesn't need daily freshness, and keeping
# it off the nightly job keeps that one fast and focused on things that
# actually change daily (service configs, databases). Scheduled an hour
# after the nightly backup-tokyo.sh so the two never compete for NFS
# bandwidth at once.
#
# Only 2 snapshots are kept — each one is large and the NAS is already
# near capacity (93% used as of 2026-09-09).
#
# Install:
#   sudo cp scripts/backup-tokyo-plex-metadata.sh /usr/local/bin/backup-tokyo-plex-metadata.sh
#   sudo chmod +x /usr/local/bin/backup-tokyo-plex-metadata.sh
#   sudo crontab -e
#   Add: 0 5 * * 0 /usr/local/bin/backup-tokyo-plex-metadata.sh >> /var/log/backup-tokyo-plex-metadata.log 2>&1

set -euo pipefail

SRC="/opt/docker/plex/Library/Application Support/Plex Media Server/Metadata"
BACKUP_ROOT="/mnt/nas/shared/backups/tokyo/plex-metadata"
DATE=$(date +%Y-%m-%d)
DEST="$BACKUP_ROOT/$DATE.tar"
LATEST_LINK="$BACKUP_ROOT/latest.tar"
LOG_PREFIX="[backup-tokyo-plex-metadata]"
KEEP=2

echo "$LOG_PREFIX Starting Plex Metadata backup — $DATE"

if ! mountpoint -q /mnt/nas/shared; then
  echo "$LOG_PREFIX ERROR: /mnt/nas/shared not mounted, aborting"
  exit 1
fi

if [ ! -d "$SRC" ]; then
  echo "$LOG_PREFIX ERROR: source dir missing: $SRC"
  exit 1
fi

mkdir -p "$BACKUP_ROOT"

# No compression: thumbnails/posters are already JPEG/PNG — gzip would
# burn CPU for near-zero size benefit. Plain sequential tar, written
# directly to the NFS mount as one continuous stream.
echo "$LOG_PREFIX Archiving $SRC..."
tar cf "$DEST" -C "$SRC" .

ln -sfn "$DEST" "$LATEST_LINK"

echo "$LOG_PREFIX Rotating old snapshots (keeping $KEEP)..."
find "$BACKUP_ROOT" -maxdepth 1 -type f -name '????-??-??.tar' | \
  sort | head -n -"$KEEP" | xargs -r rm -f

SIZE=$(du -sh "$DEST" | cut -f1)
echo "$LOG_PREFIX Backup complete — $SIZE at $DEST"
