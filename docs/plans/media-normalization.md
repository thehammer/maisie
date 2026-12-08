# Shepherd

> *"I've been in the company of fighters long enough."*  
> — Shepherd Book, Firefly

A media normalization pipeline for the \*arr ecosystem. Shepherd guides incoming media from raw download to a canonical, direct-play optimized format — clean audio tracks, correct container, subtitles handled, nothing extra.

Runs standalone (Docker, env config) or as a Maisie plugin. Integrates with Sonarr, Radarr, Bazarr, and Plex out of the box.

---

## Goal

Converge the entire Plex library to a unified, Apple TV–optimized format that enables direct play on every device, Atmos delivery to the Cinema 1200, clean language tracks, and subtitle availability without transcoding overhead.

**Target format:**
- Container: MP4
- Video: HEVC (H.265), copy from source (no re-encode)
- Audio: multi-track — EAC3 Atmos 7.1 (if available) + AC3 5.1 + AAC 2.0
- Subtitles: external SRT (Bazarr-managed) — no embedded image subs
- Languages: English + original language only (strip all other dubs and subs)
- Clean: no encode group bumpers, no pre-feature studio trailers

**Why MP4 over MKV:**  
EAC3 direct plays in MP4 on Apple TV but forces transcoding in MKV. This single difference means Apple TV direct plays DD+ Atmos from MP4 → Cinema 1200 gets Atmos, Sony TV rooms get AC3 5.1 direct play. No GPU burn for normal viewing.

**Folder structure:** unchanged — Plex naming conventions are identical for MP4 and MKV.

---

## Phase 0 — Pause Nightly HEVC Script

**Status: TODO**

The current nightly script (`/opt/docker/plex-convert/plex-convert.sh`) converts H.264 → HEVC MKV. This is the wrong direction — HEVC is correct but MKV is not the target container. Continuing it creates more MKV work to migrate later.

Actions:
- Disable the cron job for `plex-convert.sh`
- Document current conversion progress (how many files remain H.264)
- The script will be replaced by Phase 3's nightly normalization job

---

## Phase 1 — Post-Processing Pipeline (New Downloads)

**Status: TODO**  
**Scope:** Every new Sonarr/Radarr import going forward

Build a custom post-processing script wired into Sonarr and Radarr as a "Custom Script on Import." Every download gets normalized immediately on arrival before Plex indexes it.

### Processing logic

```
1. ffprobe the file → inventory all streams
2. Check compliance:
   - Container: MP4?
   - Video: HEVC?
   - Audio: AC3 5.1 present?
   - No PGS/image subs?
   - No non-English dubs?
   → If all yes: skip (already compliant)
3. Build ffmpeg command:
   - Video: -c:v copy (never re-encode)
   - Audio: build multi-track output (see below)
   - Subtitles: strip all embedded subs from container
   - Container: output .mp4
4. Atomic replace original
5. Signal Bazarr to fetch SRT for this file
6. Signal Plex to refresh metadata
```

### Audio track logic

| Source codec | Output tracks |
|---|---|
| TrueHD Atmos | EAC3 Atmos (transcode) + AC3 5.1 (transcode) + AAC 2.0 (transcode) |
| EAC3 Atmos | EAC3 Atmos (copy) + AC3 5.1 (transcode) + AAC 2.0 (transcode) |
| TrueHD non-Atmos | AC3 5.1 (transcode) + AAC 2.0 (transcode) |
| DTS-HD MA / DCA | AC3 5.1 (transcode) + AAC 2.0 (transcode) |
| EAC3 non-Atmos | AC3 5.1 (transcode) + AAC 2.0 (transcode) |
| AC3 5.1 | AC3 5.1 (copy) + AAC 2.0 (transcode) |
| AAC stereo only | AAC 2.0 (copy) |

### Language filtering

- Keep: English audio tracks, original language audio (if non-English)
- Remove: All other dubs
- Keep: English subtitle tracks, original language subtitle tracks (as text/SRT only)
- Remove: All other language subs, all image-based subs (PGS, VOBSUB)

Original language detection: use ffprobe stream metadata (`language` tag). Fall back to TMDB original_language via Radarr/Sonarr API if metadata is absent.

### Creator bumper stripping (SRT files)

Scene release SRT files often include encode group credits as subtitle entries in the first 30 seconds — "Subtitles by YIFY", group URLs, etc. Strip these as a text pass on every SRT file after download.

Detection: any subtitle entry with timestamp < 00:00:30 that matches:
- Known group names (YIFY, RARBG, YTS, FGT, etc.)
- "encoded by", "subtitles by", "subtitle by"
- URLs (http://, www.)
- Lines that are purely a group name/credit with no dialogue content

Implementation: run against every SRT file Bazarr downloads, and against all existing SRT files during Phase 3 migration. Pure text operation — no video involved.

---

## Phase 2 — Existing Library Audio Remux (Quick Win)

**Status: TODO**  
**Scope:** ~6,000 MKV files with EAC3/DCA/TrueHD/FLAC/Opus audio  
**Goal:** Enable Apple TV direct play on existing library without waiting for full MP4 migration

This is not the final state — files stay MKV — but it eliminates the worst offenders (non-Atmos EAC3, DCA, FLAC forcing transcoding) immediately.

Actions:
- Build `audio-remux.sh` for movies library
- Build `audio-remux-tv.sh` for TV library
- Audio logic: same as Phase 1 minus the container change
- Skip Atmos-flagged tracks (they're transcoding intentionally for Atmos delivery)
- Run as background job, ~6,000 files at ~30-60s each ≈ 3-5 days

Files touched by Phase 2 will still need Phase 3 migration (MKV → MP4), but Phase 2 is fast to build and immediately improves daily playback.

---

## Phase 3 — Full Library Migration (Nightly Background Job)

**Status: TODO**  
**Scope:** Entire library — all MKV files  
**Goal:** Complete convergence to target format over time

Replace the paused HEVC conversion cron with a new nightly normalization job:

```
nightly-normalize.sh
  - Picks N files per night (configurable, default 5)
  - Prioritizes: recently watched > movies > TV (shorter episodes first)
  - Full normalization: video copy, multi-track audio, strip PGS, MP4 container
  - Language filtering
  - Bumper removal (when Phase 1 approach is validated)
  - Signals Bazarr + Plex on completion
  - Logs progress to normalization-progress.csv
```

Estimated timeline: ~6,000 files at 5/night = ~3 years. Tunable. Bump to 20/night for faster convergence (each file is fast since video is always copy — maybe 3-5 min per file).

### Skipping already-migrated files

Track normalized files in a sqlite log (similar to the existing conversion tracking). On each run, check log before processing — skip if already done.

---

## Phase 4 — Multiple Editions (Future, selective)

**Status: FUTURE — only for content that genuinely has multiple cuts**

Plex Editions is designed for cases where the same title has meaningfully different versions of the content — not resolution variants:

- Director's Cut vs Theatrical Cut
- Despecialized Edition vs original release (e.g. Star Wars)
- Extended Edition vs Theatrical
- IMAX cut vs standard

```
Movies/
  Movie Title (Year)/
    Movie Title (Year) {edition-Theatrical}.mp4
    Movie Title (Year) {edition-Director's Cut}.mp4
```

**Resolution variants are not a good Editions use case.** Plex requires manual selection between Editions — there is no automatic "pick the best your device can handle" logic. Without auto-selection, maintaining two resolution copies just costs disk space with no UX benefit.

Editions work is manual and title-by-title. No automated migration — add them as you acquire them.

---

## Subtitle Strategy

Managed by Bazarr throughout all phases.

**Bazarr configuration:**
- Providers: OpenSubtitles.com (current), Podnapisi (current)
- Languages: English + original language for each item
- Type: SRT only (no PGS downloads)
- Hearing impaired: keep SDH variants as secondary
- Forced subs: keep (for foreign-language dialogue in otherwise English content)

**During normalization (Phases 1-3):**
- Strip all embedded subtitle tracks from container (PGS can't go in MP4 anyway)
- Trigger Bazarr rescan after each file is processed
- Bazarr downloads SRT and Plex picks them up as subtitle tracks

---

## Device Compatibility Matrix (Post-Migration)

| Device | Video | Audio track selected | Result |
|---|---|---|---|
| Apple TV → Cinema 1200 (eARC) | HEVC direct play | EAC3 Atmos | Direct play + Atmos |
| Apple TV → Sony TV | HEVC direct play | AC3 5.1 | Direct play + 5.1 |
| Plex Web / Mac | HEVC (browser dependent) | AAC 2.0 | Direct play or light transcode |
| Mobile | H.264 transcode or HEVC | AAC 2.0 | Transcode video only if needed |

---

## Service Architecture

The normalizer is built as `packages/shepherd/` — a standalone service that can optionally integrate as a Maisie plugin. Same code, two entry points.

**Standalone mode**: reads config from env vars, starts its own Hono server and worker loops. No Maisie required. Useful for development and isolated deployment.

**Plugin mode**: wraps the same workers and API, registers actions with the Maisie plugin registry, publishes MQTT events, gets config from Maisie's env. Dashboard can show queue progress and worker status.

Runs as its own Docker Compose service with volume mounts to the Plex library and its own SQLite database.

### Package structure

```
packages/shepherd/
  src/
    index.ts           # MaisiePlugin export
    server.ts          # Hono API — status, queue, worker control
    queue.ts           # SQLite queue + Drizzle schema
    workers/
      discover.ts      # Library scanner — creates queue entries
      subtitle.ts      # Bazarr trigger + SRT bumper stripping
      language.ts      # Strip non-English/non-original streams
      normalize.ts     # Audio normalize + MKV→MP4 (one ffmpeg pass)
      transcode.ts     # H.264→HEVC, idle-gated via Plex sessions API
      notify.ts        # Plex metadata refresh
    clients/
      plex.ts          # Session check + library refresh API
      bazarr.ts        # SRT fetch trigger
      ffmpeg.ts        # ffprobe + ffmpeg helpers
    actions.ts         # PluginAction definitions
    events.ts          # MQTT events (job started/completed/failed)
    bin/
      standalone.ts    # Entry point: env → server + workers
  package.json
  Dockerfile
```

### Queue schema

One row per media item. Each stage has a completion flag and error column. Workers claim rows for their stage, do work atomically, update the row.

```
media_queue (
  id, path, library_type (movie|tv),
  -- Stage flags
  discovered_at,
  subtitles_done_at, subtitles_error,
  language_pruned_at, language_error,
  normalized_at, normalize_error,
  transcoded_at, transcode_error,
  notified_at,
  -- Metadata cached from ffprobe
  video_codec, has_atmos, original_language, container,
  -- Control
  skip, skip_reason, priority, created_at, updated_at
)
```

### Worker model

Each worker is an async loop: pull next item for its stage → lock it → do work → update row → repeat. Workers run concurrently except transcode, which checks Plex sessions before each job and pauses if anything is playing.

Discover runs on a configurable schedule (default: daily) plus on-demand via API call (triggered by Sonarr/Radarr webhook on import).

### Stages

| Stage | What it does | Gate | Speed |
|---|---|---|---|
| Discover | Scan library, create queue entries | None | Fast |
| Subtitle | Bazarr SRT fetch + bumper strip | None | Fast (API calls) |
| Language | Strip non-target audio/sub tracks | None | Fast (stream copy) |
| Normalize | Audio normalize + MKV→MP4 | None | Medium (audio transcode + container remux) |
| Transcode | H.264→HEVC via NVENC | Plex idle | Slow (GPU encode) |
| Notify | Plex library refresh | None | Instant |

Language and Normalize are separate queue stages but Normalize does both audio and container in one ffmpeg pass (efficiency — avoid reading/writing large files twice).

---

## Implementation Order

1. **Pause nightly HEVC script** — immediate, prevents wasted work in the wrong direction
2. **Scaffold `plugin-media-normalizer`** — package structure, queue schema, worker skeleton
3. **Implement Discover + Subtitle workers** — get queue populated and SRTs flowing
4. **Implement Language + Normalize workers** — core normalization, direct play wins
5. **Implement Transcode worker** — idle-gated H.264→HEVC
6. **Wire Sonarr/Radarr webhooks** — new downloads enter the queue automatically
7. **Maisie plugin integration** — actions, events, dashboard card
8. **Phase 4** — Editions, revisit after library is stable

---

## Open Questions

- **H.264 content**: Re-encode to HEVC during Transcode stage (saves disk, burns GPU) or copy H.264 into MP4 and skip transcode (fast, leaves some H.264 long-term)? Current thinking: re-encode, since the nightly HEVC script was already doing this work and the Transcode worker is idle-gated anyway.
