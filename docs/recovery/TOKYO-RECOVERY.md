# Tokyo Recovery — 2026-07-01

OS drive (sda) failed. All media is safe on Sapporo NAS.
Lost: OS + service configs in /opt/docker/, /opt/shepherd/

## What's Recoverable

| Item | Status | Source |
|------|--------|--------|
| All media files | ✅ Safe | Sapporo NAS |
| Plex library DB (old) | ✅ Likely on Sapporo | Migrated FROM there |
| Maisie app stack | ✅ Complete | Git repo |
| Arr docker-compose | ✅ Reconstructed | `arr-docker-compose.yml` |
| Sonarr API key | ✅ | `<in Sonarr/Radarr/Bazarr Settings > General, or Tokyo ~/maisie/.env>` |
| Radarr API key | ✅ | `<in Sonarr/Radarr/Bazarr Settings > General, or Tokyo ~/maisie/.env>` |
| Bazarr API key | ✅ | `<in Sonarr/Radarr/Bazarr Settings > General, or Tokyo ~/maisie/.env>` |
| Shepherd source | ✅ Complete | `../shepherd/` repo |
| Arr service configs | ❌ Lost | Was in /opt/docker/ on sda |
| Plex metadata (recent) | ❌ Lost | Was in /opt/docker/plex/ on sda |
| Maisie .env (credentials) | ❌ Lost | Gather manually |
| NordVPN credentials | ❌ Lost | Retrieve from account |

## Step 1 — New Drive Setup

1. Install Ubuntu 24.04 LTS on new drive
2. Create user `hammer` with UID 1000
3. Set up SSH key auth from this Mac
4. Install Docker, Docker Compose, Bun (via asdf), ffmpeg, nvidia-container-toolkit
5. Set up NFS mounts:
   ```
   192.168.1.224:/volume1/PlexLibrary  /mnt/nas/plex-library  nfs4  defaults,_netdev  0  0
   192.168.1.224:/volume1/Books        /mnt/nas/books         nfs4  defaults,_netdev  0  0
   192.168.1.224:/volume1/Comics       /mnt/nas/comics        nfs4  defaults,_netdev  0  0
   192.168.1.224:/volume1/Shared       /mnt/nas/shared        nfs4  defaults,_netdev  0  0
   ```
6. Create `/opt/docker/` and `/opt/shepherd/` directories
7. Create `/mnt/storage` mount for local sdb1 (check: `lsblk`)

## Step 2 — Maisie Stack

```bash
git clone git@github.com:hammer/maisie.git ~/maisie  # or wherever
cd ~/maisie

# Create .env — fill in all TODO values (see .env.example)
cp .env.example .env
nano .env

# Deploy
./scripts/deploy-tokyo.sh
```

**Credentials needed for .env:**
- `ANTHROPIC_API_KEY` — from console.anthropic.com
- `PLEX_TOKEN` — from Plex account (sign in, get token)
- `UNIFI_USERNAME` / `UNIFI_PASSWORD` — UDM Pro admin
- `UNIFI_SSH_PASSWORD` — UDM Pro SSH password
- `SYNOLOGY_USERNAME` / `SYNOLOGY_PASSWORD` — Sapporo DSM
- `BAMBU_ACCESS_CODE` — from printer display
- `BAMBU_SERIAL` — from printer
- `HDHR_HOST` — HDHomeRun PRIME IP (check DHCP leases)
- `ROUTE53_ZONE_ID` — AWS console

## Step 3 — Arr Stack

```bash
mkdir -p /home/hammer/docker
cp arr-docker-compose.yml /home/hammer/docker/docker-compose.yml

# Edit the two TODO values:
nano /home/hammer/docker/docker-compose.yml
# - OPENVPN_USERNAME (NordVPN service credentials, not email)
# - OPENVPN_PASSWORD
# - PLEX_CLAIM (get fresh token from plex.tv/claim — valid 4 min)

cd /home/hammer/docker
docker compose up -d
```

**After services start:**
- Sonarr: http://192.168.1.10:8989 — reconfigure root folders, download client, Prowlarr sync
- Radarr: http://192.168.1.10:7878 — same
- Prowlarr: http://192.168.1.10:9696 — re-add indexers (FlareSolverr at http://flaresolverr:8191)
- Bazarr: http://192.168.1.10:6767 — API key is in its Settings > General (it generates a new one fresh, update maisie .env)
- Transmission: http://192.168.1.10:9091 — set download paths

## Step 4 — Plex Recovery

**The Plex database is on Sapporo at:**
```
/PlexMediaServer/AppData/Plex Media Server/
```
Last modified: 2026-04-01. Full metadata, artwork, watch history intact.

**CRITICAL:** The WAL file is 413MB (nearly as large as the main DB).
You MUST copy all three files together or the database will be corrupt:
- `com.plexapp.plugins.library.db`
- `com.plexapp.plugins.library.db-wal`
- `com.plexapp.plugins.library.db-shm`

**Recovery steps:**

```bash
# On new Tokyo, before starting the Plex container:
mkdir -p /opt/docker/plex/Library/Application\ Support/Plex\ Media\ Server/Plug-in\ Support/Databases

# Copy the database trio from Sapporo (via DSM File Station or rsync over SSH)
# Option A: rsync (if Synology SSH is enabled)
rsync -av hammer@192.168.1.224:/volume1/PlexMediaServer/AppData/Plex\ Media\ Server/ \
  /opt/docker/plex/Library/Application\ Support/Plex\ Media\ Server/

# Option B: mount and copy
# DSM → File Station → PlexMediaServer → download the AppData folder

# Then start Plex — SQLite will replay the WAL on first open
docker compose up -d plex
```

**After Plex starts:**
- Update library paths in Plex settings (media was on Sapporo paths, now /media/...)
- Go to Settings → Troubleshooting → Clean Bundles, then scan libraries
- Watch history and playlists should be preserved

## Step 5 — Shepherd

```bash
cd /opt/shepherd
git clone git@github.com:hammer/shepherd.git .  # or rsync from Mac
bun install

# Create config (fill in Plex token and Bazarr API key)
cp config.example.toml shepherd.toml
nano shepherd.toml

# Paths:
# [[library]] path = "/mnt/nas/plex-library/Movies" type = "movie"
# [[library]] path = "/mnt/nas/plex-library/TV Shows" type = "tv"

# Run (or add to systemd / docker)
SHEPHERD_CONFIG=shepherd.toml bun run bin/standalone.ts
```

## Step 6 — Caddy (Reverse Proxy)

Caddy runs as a systemd service (not Docker). After reinstall:
```bash
apt install caddy
# Recreate /etc/caddy/Caddyfile — Caddyfile was lost with the OS drive.
# Known proxied services (all on localhost):
#   maisie.1368bayoupathcourt.net        → :3001
#   sonarr.1368bayoupathcourt.net        → :8989
#   radarr.1368bayoupathcourt.net        → :7878
#   prowlarr.1368bayoupathcourt.net      → :9696
#   bazarr.1368bayoupathcourt.net        → :6767
#   readarr.1368bayoupathcourt.net       → :8787
#   lidarr.1368bayoupathcourt.net        → :8686
#   overseerr.1368bayoupathcourt.net     → :5055
#   transmission.1368bayoupathcourt.net  → :9091
#   calibre.1368bayoupathcourt.net       → :8083  (calibre-web)
# TODO: confirm full subdomain list with user before recreating
```

## Known API Keys (save these)

```
Sonarr:  <see the app's Settings > General, or Tokyo ~/maisie/.env>
Radarr:  <see the app's Settings > General, or Tokyo ~/maisie/.env>
Bazarr:  <see the app's Settings > General, or Tokyo ~/maisie/.env>  (may regenerate on fresh install)
```
