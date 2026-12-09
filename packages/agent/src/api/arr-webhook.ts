import { timingSafeEqual } from "node:crypto";
import path from "node:path";

/*
 * Safety for the Sonarr/Radarr webhook routes. Anything on the LAN can POST to them, and the file path in the payload ends
 * up in front of the nightly cleaner, so two things are enforced here: the caller knows the shared secret (when one is
 * configured), and the path can only ever resolve inside the media library.
 */

// Container path → host path translation for *arr webhooks
// Sonarr mounts: /mnt/nas/plex-library/TV Shows → /tv
// Radarr mounts: /mnt/nas/plex-library/Movies → /movies
// Host prefixes end in "/" so a prefix check cannot match a sibling such as "/mnt/nas/plex-library/Movies-old".
const ARR_PATH_MAP: Array<{ container: string; host: string }> = [
  { container: "/tv/", host: "/mnt/nas/plex-library/TV Shows/" },
  { container: "/movies/", host: "/mnt/nas/plex-library/Movies/" },
  { container: "/media/TV Shows/", host: "/mnt/nas/plex-library/TV Shows/" },
  { container: "/media/Movies/", host: "/mnt/nas/plex-library/Movies/" },
];

/**
 * Translates a path as the *arr container sees it into the host path, or null when it is not a path we should touch:
 * not a string, contains a NUL byte, not under a known mount, or resolves outside that mount (`..` segments).
 */
export function arrPathToHost(containerPath: unknown): string | null {
  if (typeof containerPath !== "string" || containerPath.includes("\0")) return null;
  // Normalise first so "/tv/../../etc/passwd" collapses before it is compared with a mount prefix.
  const normalized = path.posix.normalize(containerPath);
  for (const { container, host } of ARR_PATH_MAP) {
    if (!normalized.startsWith(container)) continue;
    const resolved = path.posix.resolve(host, normalized.slice(container.length));
    return resolved.startsWith(host) ? resolved : null;
  }
  return null;
}

function basicPassword(authorization: string | undefined): string | undefined {
  const match = authorization?.match(/^Basic\s+(\S+)$/i);
  if (!match?.[1]) return undefined;
  const decoded = Buffer.from(match[1], "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  return colon === -1 ? undefined : decoded.slice(colon + 1);
}

/**
 * True when the request may use the webhook. With no secret configured everything is allowed (so existing *arr
 * connections keep working until they are given one); with a secret, the caller must send it as `X-Webhook-Secret` or as
 * the password of HTTP Basic auth, which are the two ways Sonarr and Radarr can send credentials.
 */
export function webhookAuthorized(
  secret: string | undefined,
  headerSecret: string | undefined,
  authorization: string | undefined,
): boolean {
  if (!secret) return true;
  const given = headerSecret ?? basicPassword(authorization);
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}
