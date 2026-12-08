/**
 * Arr Notifier — tells Radarr/Sonarr to rescan after the nightly cleaner
 * renames a file (e.g. .mp4 → .mkv).  Without this, the arr app keeps the
 * old path in its database and shows the movie/episode as "missing".
 *
 * Only fires when the file extension changed (originalPath !== finalPath).
 * In-place cleans (same path) don't need a rescan — arr's path record is
 * still valid.
 */

import { basename, dirname } from "path";

// ── Section routing ────────────────────────────────────────────────────────────

const RADARR_SECTIONS = new Set(["Movies"]);
// Everything else (TV Shows, Cartoons, Anime, Sports) → Sonarr

// ── HTTP helpers ───────────────────────────────────────────────────────────────

function buildClient(host: string, port: number, apiKey: string, urlBase: string) {
  const base = `http://${host}:${port}${urlBase}/api/v3`;
  async function req(method: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "X-Api-Key": apiKey, "Content-Type": "application/json" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`${method} ${path} → ${res.status}`);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }
  return { req };
}

// ── Cache ──────────────────────────────────────────────────────────────────────

interface Cache {
  /** folderName (basename of path) → id */
  radarr: Map<string, number>;
  sonarr: Map<string, number>;
  builtAt: number;
}

let cache: Cache | null = null;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

function getEnv() {
  const radarrHost = process.env.RADARR_HOST;
  const radarrKey  = process.env.RADARR_API_KEY;
  const sonarrHost = process.env.SONARR_HOST;
  const sonarrKey  = process.env.SONARR_API_KEY;
  const radarrPort = Number(process.env.RADARR_PORT) || 7878;
  const sonarrPort = Number(process.env.SONARR_PORT) || 8989;
  const radarrBase = process.env.RADARR_URL_BASE || "";
  const sonarrBase = process.env.SONARR_URL_BASE || "";
  return { radarrHost, radarrKey, sonarrHost, sonarrKey, radarrPort, sonarrPort, radarrBase, sonarrBase };
}

async function buildCache(): Promise<Cache> {
  const env = getEnv();
  const radarrMap = new Map<string, number>();
  const sonarrMap = new Map<string, number>();

  if (env.radarrHost && env.radarrKey) {
    try {
      const { req } = buildClient(env.radarrHost, env.radarrPort, env.radarrKey, env.radarrBase);
      const movies: any[] = await req("GET", "/movie");
      for (const m of movies) {
        if (m.path) radarrMap.set(basename(m.path), m.id);
      }
      console.log(`[arr-notifier] Radarr cache: ${radarrMap.size} movies`);
    } catch (err) {
      console.warn(`[arr-notifier] Failed to build Radarr cache:`, err);
    }
  }

  if (env.sonarrHost && env.sonarrKey) {
    try {
      const { req } = buildClient(env.sonarrHost, env.sonarrPort, env.sonarrKey, env.sonarrBase);
      const series: any[] = await req("GET", "/series");
      for (const s of series) {
        if (s.path) sonarrMap.set(basename(s.path), s.id);
      }
      console.log(`[arr-notifier] Sonarr cache: ${sonarrMap.size} series`);
    } catch (err) {
      console.warn(`[arr-notifier] Failed to build Sonarr cache:`, err);
    }
  }

  return { radarr: radarrMap, sonarr: sonarrMap, builtAt: Date.now() };
}

async function getCache(): Promise<Cache> {
  if (!cache || Date.now() - cache.builtAt > CACHE_TTL_MS) {
    cache = await buildCache();
  }
  return cache;
}

/** Force-expire the cache so next call rebuilds it. */
export function invalidateArrCache() {
  cache = null;
}

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Notify Radarr or Sonarr that a file was renamed after cleaning.
 * Only fires when originalPath !== finalPath (extension changed).
 * Fire-and-forget safe — errors are logged, never thrown.
 */
export async function notifyArrFileRenamed(
  originalPath: string,
  finalPath: string,
  section: string,
): Promise<void> {
  if (originalPath === finalPath) return; // no rename, nothing to do

  const env = getEnv();
  const isMovie = RADARR_SECTIONS.has(section);

  if (isMovie && (!env.radarrHost || !env.radarrKey)) return;
  if (!isMovie && (!env.sonarrHost || !env.sonarrKey)) return;

  // The folder two levels up from the file is the show/movie folder
  // e.g. /mnt/nas/plex-library/Movies/Title (Year)/file.mkv → "Title (Year)"
  const folderName = basename(dirname(finalPath));

  try {
    const c = await getCache();

    if (isMovie) {
      const movieId = c.radarr.get(folderName);
      if (!movieId) {
        console.warn(`[arr-notifier] Radarr: no match for folder "${folderName}"`);
        return;
      }
      const { req } = buildClient(env.radarrHost!, env.radarrPort, env.radarrKey!, env.radarrBase);
      await req("POST", "/command", { name: "RescanMovie", movieId });
      console.log(`[arr-notifier] Radarr rescan queued: ${folderName} (id=${movieId})`);
    } else {
      // TV — folder is the episode's season dir; series folder is one level up
      // e.g. /mnt/nas/.../TV Shows/Series Name/Season 01/file.mkv → "Series Name"
      const seriesFolderName = basename(dirname(dirname(finalPath)));
      const seriesId = c.sonarr.get(seriesFolderName);
      if (!seriesId) {
        console.warn(`[arr-notifier] Sonarr: no match for series folder "${seriesFolderName}"`);
        return;
      }
      const { req } = buildClient(env.sonarrHost!, env.sonarrPort, env.sonarrKey!, env.sonarrBase);
      await req("POST", "/command", { name: "RescanSeries", seriesId });
      console.log(`[arr-notifier] Sonarr rescan queued: ${seriesFolderName} (id=${seriesId})`);
    }
  } catch (err) {
    console.warn(`[arr-notifier] Rescan failed for ${folderName}:`, err);
  }
}
