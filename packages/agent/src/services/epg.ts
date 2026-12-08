// EPG Service — fetches TV guide data from SiliconDust's free API
// using the HDHomeRun PRIME's DeviceAuth token.
//
// The SiliconDust API supports a Start= parameter for paging forward in time.
// We walk it in 4h steps up to 48h of lookahead, stopping when it returns empty.
// This keeps the cache continuously full so Plex always has a complete guide.
// After each refresh we POST /butler/RefreshEpgGuides to tell Plex to re-read
// our XMLTV immediately rather than waiting for its own polling schedule.

export interface GuideProgram {
  title: string;
  episodeTitle?: string;
  description?: string;
  startTime: number; // unix seconds
  endTime: number; // unix seconds
  imageUrl?: string;
  seriesId?: string;
  episodeNumber?: string;
  filter?: string[];
}

export interface ChannelGuide {
  number: string;
  name: string;
  imageUrl?: string;
  programs: GuideProgram[];
}

import { existsSync, mkdirSync, writeFileSync, readFileSync } from "fs";
import { join } from "path";

const GUIDE_API = "https://ipv4-api.hdhomerun.com/api/guide";
const REFRESH_INTERVAL = 30 * 60 * 1000; // 30 minutes

// Persist cache to disk so guide data survives restarts
const DATA_DIR = join(process.env.DB_PATH || join(import.meta.dir, "../../../..", "data/maisie.db"), "..");
const CACHE_PATH = join(DATA_DIR, "epg-cache.json");

let guideCache: ChannelGuide[] = [];
let deviceAuth: string | null = null;
let lastFetch = 0;
let refreshTimer: ReturnType<typeof setInterval> | null = null;

function saveCache() {
  try {
    writeFileSync(CACHE_PATH, JSON.stringify({ lastFetch, channels: guideCache }));
  } catch (err) {
    console.error(`[epg] Failed to save cache: ${err}`);
  }
}

function loadCache() {
  try {
    if (!existsSync(CACHE_PATH)) return;
    const data = JSON.parse(readFileSync(CACHE_PATH, "utf-8"));
    if (data.channels && Array.isArray(data.channels)) {
      // Prune programs older than 12h
      const cutoff = Math.floor(Date.now() / 1000) - 12 * 3600;
      guideCache = data.channels.map((ch: ChannelGuide) => ({
        ...ch,
        programs: ch.programs.filter((p: GuideProgram) => p.endTime > cutoff),
      }));
      lastFetch = data.lastFetch || 0;
      const totalPrograms = guideCache.reduce((n, ch) => n + ch.programs.length, 0);
      console.log(`[epg] Restored cache: ${guideCache.length} channels, ${totalPrograms} programs`);
    }
  } catch (err) {
    console.error(`[epg] Failed to load cache: ${err}`);
  }
}

async function fetchDeviceAuth(primeHost: string): Promise<string | null> {
  try {
    const res = await fetch(`http://${primeHost}/discover.json`);
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, unknown>;
    return (data.DeviceAuth as string) || null;
  } catch (err) {
    console.error(`[epg] Failed to get DeviceAuth: ${err}`);
    return null;
  }
}

// Fetch one ~4-6h chunk from the SiliconDust API.
// Pass `start` (unix seconds) to request data beginning at that time;
// omit for the current window.
async function fetchGuideChunk(auth: string, start?: number): Promise<ChannelGuide[]> {
  const url = start
    ? `${GUIDE_API}?DeviceAuth=${encodeURIComponent(auth)}&Start=${start}`
    : `${GUIDE_API}?DeviceAuth=${encodeURIComponent(auth)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Guide API returned ${res.status}`);
  const data = (await res.json()) as any[];

  return data.map((ch) => ({
    number: ch.GuideNumber,
    name: ch.GuideName,
    imageUrl: ch.ImageURL || undefined,
    programs: (ch.Guide || []).map((p: any) => ({
      title: p.Title,
      episodeTitle: p.EpisodeTitle || undefined,
      description: p.Synopsis || undefined,
      startTime: p.StartTime,
      endTime: p.EndTime,
      imageUrl: p.ImageURL || undefined,
      seriesId: p.SeriesID || undefined,
      episodeNumber: p.EpisodeNumber || undefined,
      filter: p.Filter || undefined,
    })),
  }));
}

// Walk the SiliconDust API forward in 4h steps to build the fullest possible
// lookahead window. Stops when the API returns no programs (free tier ceiling).
async function fetchGuideFromApi(auth: string): Promise<ChannelGuide[]> {
  const MAX_LOOKAHEAD_HOURS = 48;
  const CHUNK_STEP_HOURS = 4;
  const now = Math.floor(Date.now() / 1000);

  const channelMap = new Map<string, ChannelGuide>();
  let chunksLoaded = 0;

  for (let offsetHours = 0; offsetHours < MAX_LOOKAHEAD_HOURS; offsetHours += CHUNK_STEP_HOURS) {
    const start = offsetHours === 0 ? undefined : now + offsetHours * 3600;
    const chunk = await fetchGuideChunk(auth, start);

    // API returns empty or all channels have no programs — hit the ceiling
    if (chunk.length === 0 || chunk.every((ch) => ch.programs.length === 0)) break;

    let anyPrograms = false;
    for (const ch of chunk) {
      if (ch.programs.length === 0) continue;
      anyPrograms = true;
      const existing = channelMap.get(ch.number);
      if (existing) {
        const seen = new Set(existing.programs.map((p) => p.startTime));
        existing.programs.push(...ch.programs.filter((p) => !seen.has(p.startTime)));
      } else {
        channelMap.set(ch.number, { ...ch, programs: [...ch.programs] });
      }
    }

    if (!anyPrograms) break;
    chunksLoaded++;
  }

  const result = Array.from(channelMap.values());
  for (const ch of result) {
    ch.programs.sort((a, b) => a.startTime - b.startTime);
  }

  const lookaheadH = result[0]?.programs.length
    ? ((Math.max(...result[0].programs.map((p) => p.endTime)) - now) / 3600).toFixed(1)
    : "0";
  console.log(`[epg] Fetched ${chunksLoaded} chunks → ${result.length} channels, ~${lookaheadH}h lookahead`);

  return result;
}

export async function refreshGuide(): Promise<void> {
  const primeHost = process.env.PRIME_HOST;
  if (!primeHost) {
    console.log("[epg] No PRIME_HOST configured, skipping guide fetch");
    return;
  }

  if (!deviceAuth) {
    deviceAuth = await fetchDeviceAuth(primeHost);
    if (!deviceAuth) {
      console.error("[epg] Could not obtain DeviceAuth from PRIME");
      return;
    }
    console.log("[epg] Obtained DeviceAuth from PRIME");
  }

  try {
    const fresh = await fetchGuideFromApi(deviceAuth);
    // Merge: keep existing programs that haven't ended yet, add new ones.
    // This accumulates historical data so the XMLTV covers past programs.
    const cutoff = Math.floor(Date.now() / 1000) - 12 * 3600; // keep up to 12h of history
    const existingMap = new Map(guideCache.map((ch) => [ch.number, ch]));

    guideCache = fresh.map((ch) => {
      const existing = existingMap.get(ch.number);
      if (!existing) return ch;

      // Merge: keep old programs that ended after cutoff and aren't duplicated in fresh data
      const freshStarts = new Set(ch.programs.map((p) => p.startTime));
      const kept = existing.programs.filter(
        (p) => p.endTime > cutoff && !freshStarts.has(p.startTime),
      );
      return {
        ...ch,
        programs: [...kept, ...ch.programs].sort((a, b) => a.startTime - b.startTime),
      };
    });

    lastFetch = Date.now();
    const totalPrograms = guideCache.reduce((n, ch) => n + ch.programs.length, 0);
    console.log(
      `[epg] Loaded guide: ${guideCache.length} channels, ${totalPrograms} programs`,
    );
    saveCache();

    // Tell Plex to re-read our XMLTV now rather than waiting for its own poll schedule.
    // Fire-and-forget — don't fail the EPG refresh if Plex is temporarily unreachable.
    const plexHost = process.env.PLEX_HOST;
    const plexPort = process.env.PLEX_PORT || "32400";
    const plexToken = process.env.PLEX_TOKEN;
    if (plexHost && plexToken) {
      fetch(`http://${plexHost}:${plexPort}/butler/RefreshEpgGuides?X-Plex-Token=${plexToken}`, { method: "POST" })
        .then((r) => { if (!r.ok) console.warn(`[epg] Plex guide refresh returned ${r.status}`); })
        .catch(() => {}); // Plex may be temporarily down
    }
  } catch (err) {
    console.error(`[epg] Guide fetch failed: ${err}`);
    // Auth may have expired — clear it so next refresh re-fetches
    deviceAuth = null;
  }
}

export function getGuide(hours = 24): ChannelGuide[] {
  const now = Math.floor(Date.now() / 1000);
  const start = now - 12 * 3600; // include 12h of history
  const end = now + hours * 3600;

  return guideCache.map((ch) => ({
    ...ch,
    programs: ch.programs.filter((p) => p.endTime > start && p.startTime < end),
  }));
}

export function getGuideForChannel(channelNumber: string): GuideProgram[] {
  const ch = guideCache.find((c) => c.number === channelNumber);
  return ch?.programs || [];
}

export function getEpgStatus() {
  return {
    channelCount: guideCache.length,
    programCount: guideCache.reduce((n, ch) => n + ch.programs.length, 0),
    lastFetch: lastFetch ? new Date(lastFetch).toISOString() : null,
    hasAuth: !!deviceAuth,
  };
}

export function initEpgService() {
  console.log("[epg] Initializing EPG service");
  // Restore cached data from disk (survives restarts)
  loadCache();
  // Initial fetch after short delay to let other services start
  setTimeout(refreshGuide, 5000);
  refreshTimer = setInterval(refreshGuide, REFRESH_INTERVAL);
}

export function stopEpgService() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}
