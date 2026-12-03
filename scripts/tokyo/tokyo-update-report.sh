#!/usr/bin/env bash
# tokyo-update-report — read-only "how out of date is Tokyo?" report. Changes nothing.
# Run from the Mac:  ssh tokyo 'bash -s' < scripts/tokyo/tokyo-update-report.sh
# Used by the tokyo-updates skill. Every network call has a short timeout.
set -uo pipefail
hr() { printf '\n== %s\n' "$1"; }
TIER1="flaresolverr unpackerr recyclarr"
RETIRED="readarr"

hr "OPERATING SYSTEM"
running=$(uname -r); latest=$(dpkg -l 'linux-image-[0-9]*' 2>/dev/null | awk '/^ii/{print $2}' | sed 's/linux-image-//' | sort -V | tail -1)
echo "uptime: $(uptime -p) | running kernel: $running | newest installed: ${latest:-?}"
if [ -f /var/run/reboot-required ]; then
  age=$(( ( $(date +%s) - $(stat -c %Y /var/run/reboot-required) ) / 86400 ))
  echo "RESTART PENDING for ${age} day(s): $(sort -u /var/run/reboot-required.pkgs 2>/dev/null | tr '\n' ' ' | cut -c1-120)"
else echo "no restart pending"; fi
up=$(apt list --upgradable 2>/dev/null | grep -c upgradable); sec=$(apt list --upgradable 2>/dev/null | grep -ci security)
echo "packages upgradable: $up (security pocket: $sec) | unattended-upgrades: $(systemctl is-active unattended-upgrades), last run $(sudo stat -c %y /var/log/unattended-upgrades/unattended-upgrades.log 2>/dev/null | cut -c1-16)"
echo "notable pending: $(apt list --upgradable 2>/dev/null | grep -iE '^(docker-ce/|containerd|linux-image-generic|libc6/|openssh-server|systemd/|nvidia-)' | cut -d/ -f1 | sort -u | tr '\n' ' ')"

hr "DOCKER ENGINE"
echo "$(docker version --format 'server {{.Server.Version}}' 2>/dev/null) | latest in repo: $(apt-cache policy docker-ce 2>/dev/null | awk '/Candidate/{print $2}' | cut -c1-14) | live-restore: $(docker info --format '{{.LiveRestoreEnabled}}' 2>/dev/null)"

hr "CONTAINER IMAGES (age = days since the image was built; newer? = registry has a different digest)"
printf '%-26s %-6s %-9s %-7s %s\n' container age newer? tier image
for c in $(docker ps --format '{{.Names}}'); do
  img=$(docker inspect -f '{{.Config.Image}}' "$c"); iid=$(docker inspect -f '{{.Image}}' "$c")
  cr=$(docker image inspect -f '{{.Created}}' "$iid" 2>/dev/null | cut -c1-10); age="?"; [ -n "$cr" ] && age=$(( ( $(date +%s) - $(date -d "$cr" +%s) ) / 86400 ))
  local_d=$(docker image inspect -f '{{index .RepoDigests 0}}' "$iid" 2>/dev/null | sed 's/.*@//')
  newer="n/a"
  if [ -n "$local_d" ]; then
    remote_d=$(timeout 25 docker buildx imagetools inspect "$img" 2>/dev/null | awk '/^Digest:/{print $2; exit}')
    if [ -z "$remote_d" ]; then newer="unknown"; elif [ "$remote_d" = "$local_d" ]; then newer="no"; else newer="YES"; fi
  fi
  tier=2; case " $TIER1 " in *" $c "*) tier=1;; esac; case " $RETIRED " in *" $c "*) tier="3(ret)";; esac
  printf '%-26s %-6s %-9s %-7s %s\n' "$c" "${age}d" "$newer" "$tier" "$img"
done | sort -k2 -t' ' -rn | cut -c1-110
echo "(built locally, not compared: maisie-maisie-1, shepherd, maisie-synthetic-hdhr-1, maisie-tokyo-streamer-1, maisie-ssdp-1)"

hr "APPS (self-reported)"
python3 - <<'PY'
import json, re, urllib.request
env = open("/home/hammer/maisie/.env").read()
def key(n):
    m = re.search(r"^%s=(.+)$" % n, env, re.M); return m.group(1).strip().strip("\"'") if m else None
def get(url, headers=None, t=20):
    try: return json.load(urllib.request.urlopen(urllib.request.Request(url, headers=headers or {}), timeout=t))
    except Exception as e: return None
for app, port, k in (("sonarr", 8989, "SONARR_API_KEY"), ("radarr", 7878, "RADARR_API_KEY")):
    kk = key(k)
    if not kk: print(app, ": no API key in .env"); continue
    h = {"X-Api-Key": kk}
    st = get("http://127.0.0.1:%d/api/v3/system/status" % port, h) or {}
    health = get("http://127.0.0.1:%d/api/v3/health" % port, h) or []
    upd = [x["message"][:70] for x in health if "update" in x["message"].lower()]
    print("%-8s v%s | %s" % (app, st.get("version", "?"), upd[0] if upd else "no update flagged"))
p = get("https://plex.tv/api/downloads/5.json", t=15)
try:
    latest = p["computer"]["Linux"]["version"]
except Exception: latest = "?"
import subprocess
cur = subprocess.run(["docker", "exec", "plex", "sh", "-c", "grep -m1 -oE 'Plex Media Server v[0-9.]+-[a-z0-9]+' '/config/Library/Application Support/Plex Media Server/Logs/Plex Media Server.log'"], capture_output=True, text=True, timeout=30).stdout.strip()
print("plex     %s | latest public: %s" % (cur.replace("Plex Media Server ", "") or "?", latest))
PY

hr "AUTOMATION"
echo "tier-1 weekly timer: $(systemctl is-enabled tokyo-update-tier1.timer 2>/dev/null) | next: $(systemctl list-timers tokyo-update-tier1.timer --no-pager 2>/dev/null | sed -n 2p | awk '{print $1,$2,$3}')"
echo "last tier-1 run:"; sudo tail -n 8 /var/log/tokyo-update-tier1.log 2>/dev/null | sed 's/^/  /' || echo "  (no log yet)"

hr "SPACE"
echo "local disk: $(df -h / | tail -1 | awk '{print $3" used, "$4" free ("$5")"}') | docker images: $(docker system df 2>/dev/null | awk 'NR==2{print $4" ("$5" "$6" reclaimable)"}') | NAS: $(df -h /mnt/nas/shared | tail -1 | awk '{print $4" free ("$5" used)"}')"
echo; echo "(read-only report; nothing was changed)"
