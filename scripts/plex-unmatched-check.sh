#!/bin/bash
# plex-unmatched-check.sh — lightweight Plex library-match health check.
#
# Queries Plex's own SQLite library DB directly (read-only, WAL-safe — does
# not lock or contend with Plex's own writes) for items whose guid is
# "local://..." — Plex's marker for a completely unmatched item, as opposed
# to a real agent match like "plex://movie/...". Fast: a couple of indexed
# COUNT/SELECT queries against the metadata_items table, not a full library
# scan via the HTTP API.
#
# Background (2026-10-11): confirmed via cross-reference with Shepherd's
# queue that at least some unmatched items correlate almost to the second
# with Shepherd's notifiedAt timestamp — i.e. they go unmatched right as
# Shepherd tells Plex about a (new or just-replaced) file. This script is
# for ongoing monitoring of that; it doesn't fix the root cause.
#
# Usage: ./scripts/plex-unmatched-check.sh [host]
#   host defaults to 192.168.1.10 (Tokyo)

set -euo pipefail

HOST="${1:-192.168.1.10}"
DB="/opt/docker/plex/Library/Application Support/Plex Media Server/Plug-in Support/Databases/com.plexapp.plugins.library.db"

ssh "hammer@${HOST}" "sudo sqlite3 'file:${DB}?mode=ro'" << 'SQL'
.timeout 5000
.headers on
.mode column

SELECT
  ls.name AS library,
  COUNT(*) AS total_items,
  SUM(CASE WHEN mi.guid LIKE 'local://%' THEN 1 ELSE 0 END) AS unmatched
FROM metadata_items mi
JOIN library_sections ls ON ls.id = mi.library_section_id
WHERE mi.metadata_type IN (1, 2)  -- 1=movie, 2=show
  AND mi.deleted_at IS NULL
  AND mi.parent_id IS NULL        -- top-level items only, not episodes/seasons
GROUP BY ls.name
ORDER BY unmatched DESC;

.print ""
.print "-- Unmatched items (most recently updated first) --"

SELECT
  mi.title,
  mi.year,
  datetime(mi.added_at, 'unixepoch')   AS added,
  datetime(mi.updated_at, 'unixepoch') AS updated,
  mi.guid
FROM metadata_items mi
WHERE mi.metadata_type IN (1, 2)
  AND mi.deleted_at IS NULL
  AND mi.parent_id IS NULL
  AND mi.guid LIKE 'local://%'
ORDER BY mi.updated_at DESC;
SQL
