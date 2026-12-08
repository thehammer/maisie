#!/usr/bin/env bash
# tokyo-health — lightweight health watchdog for Tokyo (runs every 5 min via systemd timer).
# Checks the failure modes that actually hurt us: memory/swap exhaustion, disk filling,
# NAS mounts missing or hung, containers holding STALE NAS bind mounts (started before the
# mount finished), crash-looping/OOM-killed containers, Plex/Maisie not answering, backup
# staleness. Alerts only on state changes (plus a reminder every REMIND_EVERY_S while failing).
# Cheap by design: no recursive scans, every probe has a timeout.
set -uo pipefail

CONF=/etc/tokyo-health.conf
STATE_DIR=/var/lib/tokyo-health
STATE=$STATE_DIR/state.tsv          # name<TAB>status<TAB>since_epoch<TAB>last_alert_epoch
RESTARTS=$STATE_DIR/restarts.tsv    # container<TAB>restart_count
mkdir -p "$STATE_DIR"; touch "$STATE" "$RESTARTS"

MEM_AVAIL_MIN_MB=1500
SWAP_USED_MAX_PCT=60
LOAD5_MAX=14
DISK_FREE_MIN_GB=40
DISK_USED_MAX_PCT=88
MAISIE_MEM_MAX_MB=2200
HOMEKIT_MEM_MAX_MB=800   # container limit is 1g; idle target is < 150MB
SHEPHERD_SCRATCH_MAX_GB=90
PLEX_WAL_MAX_MB=1500
BACKUP_MAX_AGE_H=30
REMIND_EVERY_S=21600
NAS_MOUNTS="plex-library shared books comics magazines games"
BACKUP_ROOT=/mnt/nas/shared/backups/tokyo
HEARTBEAT_URL=""
# shellcheck disable=SC1090
[ -f "$CONF" ] && . "$CONF"

NOW=$(date +%s)
declare -A RESULT DETAIL
set_result() { RESULT[$1]=$2; DETAIL[$1]=${3:-}; }   # name status(OK|WARN|FAIL) detail

# ── host resources ───────────────────────────────────────────────
avail_mb=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
swap_total=$(awk '/SwapTotal/{print $2}' /proc/meminfo); swap_free=$(awk '/SwapFree/{print $2}' /proc/meminfo)
swap_pct=0; [ "${swap_total:-0}" -gt 0 ] && swap_pct=$(( (swap_total - swap_free) * 100 / swap_total ))
# swap alone is noisy (old pages can sit in swap for days); alert on swap only when RAM is also tight
if [ "$avail_mb" -lt "$MEM_AVAIL_MIN_MB" ] || { [ "$swap_pct" -gt "$SWAP_USED_MAX_PCT" ] && [ "$avail_mb" -lt 4000 ]; }; then
  set_result memory FAIL "available ${avail_mb}MB, swap ${swap_pct}% used"
else set_result memory OK "available ${avail_mb}MB, swap ${swap_pct}%"; fi

load5=$(awk '{print $2}' /proc/loadavg)
if awk -v l="$load5" -v m="$LOAD5_MAX" 'BEGIN{exit !(l>m)}'; then set_result load WARN "load5 $load5 (> $LOAD5_MAX)"
else set_result load OK "load5 $load5"; fi

read -r free_gb used_pct < <(df -BG --output=avail,pcent / | tail -1 | tr -d 'G%' | awk '{print $1, $2}')
if [ "$free_gb" -lt "$DISK_FREE_MIN_GB" ] || [ "$used_pct" -gt "$DISK_USED_MAX_PCT" ]; then
  set_result disk FAIL "root disk ${used_pct}% used, ${free_gb}GB free"
else set_result disk OK "root disk ${used_pct}% used, ${free_gb}GB free"; fi

# ── NAS mounts ───────────────────────────────────────────────────
bad=""
for m in $NAS_MOUNTS; do
  p=/mnt/nas/$m
  if ! mountpoint -q "$p"; then bad="$bad $m(not mounted)"
  elif ! timeout 20 stat "$p" >/dev/null 2>&1; then bad="$bad $m(hung)"; fi
done
if [ -n "$bad" ]; then set_result nas_mounts FAIL "$bad"; else set_result nas_mounts OK "all mounted"; fi

# ── docker: containers, restarts/OOM, stale NAS binds ────────────
if timeout 30 docker info >/dev/null 2>&1; then
  down=$(timeout 30 docker ps -a --format '{{.Names}}|{{.Status}}' | grep -E 'Exited|Created|Restarting|Paused|unhealthy' | cut -d'|' -f1 | tr '\n' ' ')
  if [ -n "$down" ]; then set_result containers FAIL "not healthy: $down"; else set_result containers OK "all running"; fi

  ev=""; : > "$RESTARTS.new"
  while IFS='|' read -r name rc oom; do
    prev=$(awk -F'\t' -v n="$name" '$1==n{print $2}' "$RESTARTS")
    printf '%s\t%s\n' "$name" "$rc" >> "$RESTARTS.new"
    if [ -n "$prev" ] && [ "$rc" -gt "$prev" ]; then ev="$ev $name(restarts $prev→$rc)"; fi
    [ "$oom" = "true" ] && ev="$ev $name(OOMKilled)"
  done < <(timeout 30 docker inspect -f '{{.Name}}|{{.RestartCount}}|{{.State.OOMKilled}}' $(docker ps -aq) 2>/dev/null | sed 's#^/##')
  mv "$RESTARTS.new" "$RESTARTS"
  if [ -n "$ev" ]; then set_result restarts WARN "$ev"; else set_result restarts OK "no new restarts"; fi

  stale=""
  for c in $(timeout 30 docker ps --format '{{.Names}}'); do
    while IFS='>' read -r src dst; do
      [ -z "$src" ] && continue
      hn=$(timeout 15 ls -A "$src" 2>/dev/null | head -5 | wc -l)
      cn=$(timeout 15 docker exec "$c" sh -c "ls -A \"$dst\" 2>/dev/null | head -5 | wc -l" 2>/dev/null)
      [ "$hn" != "$cn" ] && stale="$stale $c:$dst"
    done < <(timeout 15 docker inspect -f '{{range .Mounts}}{{if eq .Type "bind"}}{{.Source}}>{{.Destination}}{{println}}{{end}}{{end}}' "$c" | grep -E '^/mnt/nas/')
  done
  if [ -n "$stale" ]; then set_result stale_binds FAIL "stale NAS mounts (restart needed):$stale"; else set_result stale_binds OK "all NAS binds match host"; fi

  # Transmission's data dir lives on the NAS (bind-mounted at /opt/docker/transmission/data via fstab).
  # If that mount is missing after a reboot, downloads would silently fill Tokyo's local disk
  # (or fail, since the underlying dir is immutable). Only checked once the fstab entry exists.
  if grep -qE '^[^#]*[[:space:]]/opt/docker/transmission/data[[:space:]]' /etc/fstab 2>/dev/null; then
    if mountpoint -q /opt/docker/transmission/data; then set_result transmission_mount OK "downloads dir mounted from NAS"
    else set_result transmission_mount FAIL "/opt/docker/transmission/data is NOT mounted from the NAS"; fi
  fi

  mm=$(timeout 30 docker stats --no-stream --format '{{.MemUsage}}' maisie-maisie-1 2>/dev/null | awk '{v=$1; if (v ~ /GiB/) {sub(/GiB/,"",v); print int(v*1024)} else {sub(/MiB/,"",v); print int(v)}}')
  if [ -n "${mm:-}" ] && [ "$mm" -gt "$MAISIE_MEM_MAX_MB" ]; then set_result maisie_mem FAIL "maisie using ${mm}MB (leak?)"; else set_result maisie_mem OK "maisie ${mm:-?}MB"; fi

  hm=$(timeout 30 docker stats --no-stream --format '{{.MemUsage}}' maisie-homekit-protect-1 2>/dev/null | awk '{v=$1; if (v ~ /GiB/) {sub(/GiB/,"",v); print int(v*1024)} else {sub(/MiB/,"",v); print int(v)}}')
  if [ -n "${hm:-}" ] && [ "$hm" -gt "$HOMEKIT_MEM_MAX_MB" ]; then set_result homekit_mem FAIL "homekit-protect using ${hm}MB (leak?)"; else set_result homekit_mem OK "homekit-protect ${hm:-not running}MB"; fi

  sc=$(timeout 30 docker exec shepherd sh -c 'du -sm /tmp/shepherd-scratch 2>/dev/null | cut -f1' 2>/dev/null)
  if [ -n "${sc:-}" ] && [ "$sc" -gt $((SHEPHERD_SCRATCH_MAX_GB*1024)) ]; then set_result shepherd_scratch WARN "scratch $((sc/1024))GB"; else set_result shepherd_scratch OK "scratch $(( ${sc:-0}/1024 ))GB"; fi
else
  set_result containers FAIL "docker daemon not responding"
fi

# ── service endpoints ────────────────────────────────────────────
c=$(curl -s -m 8 -o /dev/null -w '%{http_code}' http://127.0.0.1:32400/identity); [ "$c" = 200 ] && set_result plex OK "answering" || set_result plex FAIL "plex http=$c"
c=$(curl -s -m 8 -o /dev/null -w '%{http_code}' http://127.0.0.1:3001/api/health); [ "$c" = 200 ] && set_result maisie OK "answering" || set_result maisie FAIL "maisie http=$c"
# HomeKit Protect bridge: /health is always 200 while the process lives; "ok" means Protect is connected too.
# FAIL only when it was not ok on the previous run as well (a UDM or Protect restart heals within a run or two).
hk=$(curl -s -m 8 http://127.0.0.1:5057/health 2>/dev/null | sed -n 's/^{"status":"\([a-z]*\)".*/\1/p')
HK_BAD="$STATE_DIR/homekit_protect.bad"
if [ "$hk" = ok ]; then rm -f "$HK_BAD"; set_result homekit_protect OK "bridge ok"
elif [ -f "$HK_BAD" ]; then set_result homekit_protect FAIL "bridge status ${hk:-unreachable} for 2+ runs"
else : > "$HK_BAD"; set_result homekit_protect OK "bridge status ${hk:-unreachable} (first run, watching)"; fi
PLEXDB="/opt/docker/plex/Library/Application Support/Plex Media Server/Plug-in Support/Databases"
walmb=$(( ( $(stat -c %s "$PLEXDB"/com.plexapp.plugins.library.db-wal 2>/dev/null || echo 0) + $(stat -c %s "$PLEXDB"/com.plexapp.plugins.library.blobs.db-wal 2>/dev/null || echo 0) ) / 1048576 ))
[ "$walmb" -gt "$PLEX_WAL_MAX_MB" ] && set_result plex_wal WARN "plex WAL ${walmb}MB (not checkpointing)" || set_result plex_wal OK "plex WAL ${walmb}MB"

# ── backups ──────────────────────────────────────────────────────
if mountpoint -q /mnt/nas/shared; then
  newest=$(ls -1d "$BACKUP_ROOT"/20* 2>/dev/null | tail -1)
  if [ -z "$newest" ]; then set_result backup FAIL "no backups found"
  else age_h=$(( (NOW - $(stat -c %Y "$newest")) / 3600 ))
    [ "$age_h" -gt "$BACKUP_MAX_AGE_H" ] && set_result backup FAIL "newest backup $(basename "$newest") is ${age_h}h old" || set_result backup OK "newest $(basename "$newest") ${age_h}h old"
  fi
else set_result backup FAIL "backup share not mounted"; fi

# ── disk hardware ────────────────────────────────────────────────
if command -v smartctl >/dev/null; then
  s=$(smartctl -H /dev/sda 2>/dev/null | awk -F': ' '/overall-health/{print $2}')
  [ "$s" = PASSED ] && set_result smart OK "SMART PASSED" || set_result smart FAIL "SMART health: ${s:-unknown}"
fi

# ── state transitions → alerts ───────────────────────────────────
: > "$STATE.new"; alerts=""; recov=""
for name in "${!RESULT[@]}"; do
  st=${RESULT[$name]}; prev=$(awk -F'\t' -v n="$name" '$1==n' "$STATE")
  pst=$(echo "$prev" | cut -f2); since=$(echo "$prev" | cut -f3); last=$(echo "$prev" | cut -f4)
  [ -z "$pst" ] && { pst=OK; since=$NOW; last=0; }
  [ "$st" != "$pst" ] && since=$NOW
  if [ "$st" != OK ]; then
    if [ "$st" != "$pst" ] || [ $((NOW - ${last:-0})) -ge "$REMIND_EVERY_S" ]; then
      alerts="$alerts\n[$st] $name: ${DETAIL[$name]}"; last=$NOW
    fi
  elif [ "$pst" != OK ]; then recov="$recov\n[OK] $name recovered: ${DETAIL[$name]}"; fi
  printf '%s\t%s\t%s\t%s\n' "$name" "$st" "$since" "${last:-0}" >> "$STATE.new"
done
mv "$STATE.new" "$STATE"

# machine-readable status for dashboards / quick checks
{ echo "{\"checked_at\":\"$(date -u +%FT%TZ)\",\"checks\":{"; first=1
  for name in "${!RESULT[@]}"; do [ $first = 0 ] && echo ","; first=0
    printf '"%s":{"status":"%s","detail":"%s"}' "$name" "${RESULT[$name]}" "$(echo "${DETAIL[$name]}" | sed 's/"/\\"/g')"; done
  echo "}}"; } > "$STATE_DIR/status.json"

[ -n "$alerts" ] && /usr/local/bin/tokyo-notify "Tokyo health: problem" "$(printf '%b' "$alerts")"
[ -n "$recov" ]  && /usr/local/bin/tokyo-notify "Tokyo health: recovered" "$(printf '%b' "$recov")"
# dead-man's switch: an external service alerts if these pings STOP (covers a full hang)
[ -n "$HEARTBEAT_URL" ] && curl -fsS -m 10 "$HEARTBEAT_URL" >/dev/null 2>&1
exit 0
