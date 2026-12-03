#!/usr/bin/env bash
# tokyo-update-tier1 — keep the low-risk "tier 1" containers current, unattended.
#
# Tier 1 (decided with the user 2026-11-30): flaresolverr, unpackerr, recyclarr. Stateless or
# near-stateless helpers where a bad release has a small blast radius. Everything else (Plex, the
# *arr apps, Home Assistant, AdGuard, ...) is tier 2: reported by the tokyo-updates skill and
# updated by hand in a maintenance window. Runs weekly from tokyo-update-tier1.timer (as root).
#
# For each service: record the current image ID, `compose pull`, and only if the image changed
# recreate that one container, wait for it to be running, and log the outcome. The previous image
# is tagged tokyo-rollback/<service>:prev so a bad update can be undone with:
#   docker tag tokyo-rollback/<service>:prev <image>:latest && docker compose -f $COMPOSE up -d <service>
set -uo pipefail

COMPOSE=/home/hammer/docker/docker-compose.yml
SERVICES="flaresolverr unpackerr recyclarr"
LOG=/var/log/tokyo-update-tier1.log
exec >> "$LOG" 2>&1
echo "=== $(date -u +%FT%TZ) tier-1 update run"

cd "$(dirname "$COMPOSE")" || exit 1
cmd=(docker compose -f "$COMPOSE")
changed=""
for s in $SERVICES; do
  img=$("${cmd[@]}" config --images "$s" 2>/dev/null | head -1)
  old=$(docker image inspect -f '{{.Id}}' "$img" 2>/dev/null || echo none)
  if ! "${cmd[@]}" pull -q "$s"; then echo "[$s] pull FAILED, leaving as is"; continue; fi
  new=$(docker image inspect -f '{{.Id}}' "$img" 2>/dev/null || echo none)
  if [ "$old" = "$new" ]; then echo "[$s] already current"; continue; fi
  [ "$old" != none ] && docker tag "$old" "tokyo-rollback/$s:prev" 2>/dev/null
  echo "[$s] new image ${new:7:12} (was ${old:7:12}) -> recreating"
  changed="$changed $s"
  "${cmd[@]}" up -d --no-deps "$s" || echo "[$s] up -d FAILED"
done

for s in $changed; do
  ok=no
  for _ in $(seq 1 12); do
    st=$(docker inspect -f '{{.State.Status}}' "$s" 2>/dev/null)
    [ "$st" = running ] && { sleep 5; [ "$(docker inspect -f '{{.State.Status}}' "$s" 2>/dev/null)" = running ] && ok=yes && break; }
    sleep 5
  done
  [ "$ok" = yes ] && echo "[$s] running after update" || echo "[$s] NOT RUNNING after update -> roll back with the command in this script's header"
done
docker image prune -f >/dev/null 2>&1 && echo "pruned dangling images"
[ -z "$changed" ] && echo "nothing to update" || echo "updated:$changed"
