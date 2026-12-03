---
name: tokyo-updates
description: Check how up to date Tokyo (the Maisie production host) is: OS packages and pending reboot, Docker engine, every container image, and app versions (Sonarr, Radarr, Plex). Reports what is behind, classifies it by update tier, and proposes (never applies) updates. Use when the user asks "is Tokyo up to date?", "check for updates", "what needs updating", "update report", or before/after a maintenance window.
---

# Tokyo update check

Read-only report plus a recommendation. Nothing is changed unless the user approves a specific update.

## 1. Run the report

```bash
cd "/Users/hammer/Software Development/Open Source/maisie"
ssh tokyo 'bash -s' < scripts/tokyo/tokyo-update-report.sh
```

It takes about 25 seconds (it asks each registry whether a newer image exists; it pulls nothing).
It covers: running vs installed kernel and "restart pending" age, upgradable apt packages (security
count, Docker/containerd/nvidia/libc), Docker engine version and live-restore, every container
(image age, registry has newer digest?, tier), Sonarr/Radarr/Plex versions, the tier-1 timer, and space.

How to read it:
- `newer? YES` means the registry's digest differs from the local one; `no` means current; `n/a`
  means the image has no registry digest locally; `unknown` means locally built or the lookup failed.
- Image **age is not staleness.** Many projects release rarely (Unpackerr was 267 days old and
  already the newest release). Trust `newer?`, not age.
- Locally built images (maisie, shepherd, synthetic-hdhr, tokyo-streamer, ssdp) are never "newer";
  they only pick up base-image fixes when rebuilt (`docker compose build --pull`).

## 2. Summarize for the user (short)

Lead with whether anything is urgent (restart pending > 7 days, security updates waiting, a service
unhealthy). Then group by tier:

| Tier | Services | Policy |
|---|---|---|
| 1 | flaresolverr, unpackerr, recyclarr | Updated automatically every Sunday ~17:00 UTC by `tokyo-update-tier1.timer` (`/usr/local/bin/tokyo-update-tier1`, log `/var/log/tokyo-update-tier1.log`). Report the last run. Recyclarr is pinned to the `8` tag because Docker Hub no longer has `latest`. |
| 2 | Plex, Sonarr, Radarr, Prowlarr, Lidarr, Bazarr, Overseerr, Transmission (haugene), AdGuard, Home Assistant, Kometa, Codex, Mylar3, Calibre(-Web), LazyLibrarian, audiobookshelf, go2rtc, mosquitto | Notify only. Apply by hand, one service at a time, with the user's approval. |
| 3 | readarr | Project is retired upstream, so no updates will ever arrive. Kept on purpose (the user decided on 2026-11-30); do not flag it as "behind". |
| local | maisie, shepherd, synthetic-hdhr, tokyo-streamer, ssdp | Our own code; rebuilt on deploy. Rebuild with `--pull` during a maintenance window. |

Flag major-version jumps explicitly (for example Radarr v6 to v7) and say what could break. Mention
the OS items separately: kernel and libc come from unattended-upgrades but need a reboot; Docker and
containerd are NOT covered by unattended-upgrades.

## 3. Applying updates (only after the user approves, and say which)

Never apply anything as part of the check itself.

Tier 2, one service:
1. Pre-check: `docker ps` healthy, watchdog green (`/var/lib/tokyo-health/status.json`), nothing
   mid-import (Sonarr/Radarr queue), no Shepherd ffmpeg running (`pgrep -x ffmpeg`) if the service is Plex.
2. Back up its config (`/opt/docker/<service>` is already in the nightly backup; for a database-heavy
   app take a copy first, for example `cp -a /opt/docker/sonarr /opt/docker/sonarr.bak-$(date +%F)`).
3. Tag the current image for rollback: `docker tag <image> tokyo-rollback/<svc>:prev`.
4. `cd /home/hammer/docker && docker compose pull <svc> && docker compose up -d --no-deps <svc>`.
5. Verify: container running, web UI/API answers, the app's own health page, its connections (for
   Sonarr/Radarr: download client test, indexers, webhook to Shepherd), watchdog still green.
6. Roll back if needed: `docker tag tokyo-rollback/<svc>:prev <image>` then `up -d --no-deps <svc>`.
Do not run `docker image prune -a` as part of this (it deletes the rollback tags).

Maintenance window (reboot + Docker engine), only on explicit approval, at a quiet time (not during
Shepherd's window 06:00-12:00 UTC or the backup at 04:00 UTC):
1. Before: no ffmpeg running; pause Transmission torrents; run `sudo /usr/local/bin/backup-tokyo-databases.sh`;
   note `docker ps` count (28); confirm the NAS is up.
2. To keep containers alive across future Docker upgrades, enable `"live-restore": true` in
   `/etc/docker/daemon.json` once (that single daemon restart bounces containers).
3. `sudo apt-get update && sudo apt-get -y upgrade` (Docker, containerd, nvidia toolkit, kernel), then `sudo reboot`.
4. After (wait ~5 minutes): all `/mnt/nas/*` mounted, `/opt/docker/transmission/data` mounted from the
   NAS (a reboot is the real test of the fstab bind mount and `docker.service.d/10-after-nas.conf`),
   28/28 containers up, Plex/Maisie/AdGuard answer, resume torrents, run the watchdog
   (`sudo systemctl start tokyo-health.service`), then re-run this report.
5. Never apply firmware: the HP Z620 BIOS does not support UEFI capsule updates, and fwupd's pending
   items are Secure Boot certificates. Leave them.

## 4. Hard rules

- Read-only unless the user approves a named update. No auto-reboot, ever (a reboot needs a person).
- Do not move Radarr/Sonarr across a major version, or upgrade Plex while someone may be watching,
  without telling the user first.
- Docker Hub rate limits are fine for this report (it only reads manifests), but do not loop it.
- If the report script fails partway, say which section failed rather than guessing.

## 5. Scheduling later

The report is a plain script, so it can be run on a schedule (for example the Maisie morning check or
a cron/loop that runs `ssh tokyo 'bash -s' < scripts/tokyo/tokyo-update-report.sh` monthly). No alert
channel exists yet, so a scheduled run only helps if its output is read by Maisie or the user.
