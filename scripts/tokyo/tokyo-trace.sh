#!/usr/bin/env bash
# tokyo-trace — lightweight "flight recorder" for Tokyo load spikes and freezes.
#
# Every INTERVAL seconds it checks the load average and the number of processes stuck in
# uninterruptible disk wait (D state). Only when something looks wrong (load >= LOAD_MIN or
# D-state >= D_MIN) does it append a snapshot: pressure stall info, vmstat, the busiest
# processes, and every D-state process, each tagged with the Docker container it belongs to.
# It never calls docker in the hot path (docker is exactly what hangs); container names come
# from a map file refreshed only while the box is calm.
#
# Why: Tokyo's Docker daemon stopped responding for up to ~40 min several mornings (Nov 12-17)
# and we could not tell which workload was responsible. Read the log with:
#   sudo less /var/log/tokyo-trace.log      (rotated daily, 7 days kept)
set -uo pipefail

LOG=/var/log/tokyo-trace.log
STATE=/var/lib/tokyo-trace
MAP=$STATE/containers.map
INTERVAL=${INTERVAL:-15}
LOAD_MIN=${LOAD_MIN:-5.0}
D_MIN=${D_MIN:-5}
MAP_EVERY=${MAP_EVERY:-300}
mkdir -p "$STATE"; touch "$LOG"

last_map=0
name_of() {   # name_of <cgroup-string> -> container name or '-'
  local id; id=$(printf '%s' "$1" | grep -oE '[0-9a-f]{64}' | head -1)
  [ -z "$id" ] && { echo "-"; return; }
  awk -v id="${id:0:12}" '$1==id {print $2; found=1} END{if(!found) print "docker:" id}' "$MAP" 2>/dev/null
}

annotate() {  # reads `ps -eo state,pid,pcpu,pmem,etimes,comm,cgroup` lines on stdin
  while read -r st pid cpu mem et comm cg; do
    printf '  %s pid=%-7s cpu=%-5s mem=%-4s up=%-7ss %-16s [%s]\n' "$st" "$pid" "$cpu" "$mem" "$et" "$comm" "$(name_of "$cg")"
  done
}

while true; do
  now=$(date +%s)
  if [ $((now - last_map)) -ge "$MAP_EVERY" ] && awk -v l="$(cut -d' ' -f1 /proc/loadavg)" 'BEGIN{exit !(l<3)}'; then
    timeout 10 docker ps --format '{{.ID}} {{.Names}}' > "$MAP.new" 2>/dev/null && mv "$MAP.new" "$MAP"
    last_map=$now
  fi

  read -r l1 l5 l15 _ < /proc/loadavg
  dcount=$(ps -eo state --no-headers | grep -c '^D')
  if awk -v l="$l1" -v m="$LOAD_MIN" 'BEGIN{exit !(l>=m)}' || [ "$dcount" -ge "$D_MIN" ]; then
    {
      echo "=== $(date -u +%FT%TZ)  load $l1 $l5 $l15  D-state=$dcount"
      echo " pressure: io[$(sed -n 1p /proc/pressure/io | cut -d' ' -f2-4)] mem[$(sed -n 1p /proc/pressure/memory | cut -d' ' -f2-4)] cpu[$(sed -n 1p /proc/pressure/cpu | cut -d' ' -f2-4)]"
      echo " mem: $(awk '/MemAvailable/{printf "avail=%dMB ",$2/1024} /SwapFree/{printf "swapfree=%dMB",$2/1024}' /proc/meminfo)  vmstat: $(vmstat 1 2 | tail -1 | awk '{print "si="$7" so="$8" bi="$9" bo="$10" wa="$16}')"
      s=$(date +%s%N); timeout 5 docker info >/dev/null 2>&1; rc=$?; echo " docker info: rc=$rc $(( ($(date +%s%N) - s) / 1000000 ))ms"
      echo " top by cpu:"
      ps -eo state,pid,pcpu,pmem,etimes,comm,cgroup --sort=-pcpu --no-headers | head -6 | annotate
      echo " D-state (blocked on disk):"
      ps -eo state,pid,pcpu,pmem,etimes,comm,cgroup --no-headers | awk '$1=="D"' | head -12 | annotate
    } >> "$LOG" 2>/dev/null
  fi
  # keep the log bounded even if logrotate is not running (20 MB)
  [ "$(stat -c %s "$LOG" 2>/dev/null || echo 0)" -gt 20971520 ] && : > "$LOG"
  sleep "$INTERVAL"
done
