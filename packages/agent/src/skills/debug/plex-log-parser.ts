// Plex log analyzer — parses Plex Media Server.log to surface buffering events
// and correlate them with errors/warnings in the same time window.
//
// The Plex server pings a /:/timeline endpoint every ~5 seconds during playback.
// Each ping includes bufferedTime (seconds of video ahead of the playhead).
// When bufferedTime drops near zero, the "server not fast enough" error fires.
//
// Usage: parsePlexLogs({ logDir: '/plex-logs', windowHours: 4, thresholdSecs: 30 })

import { existsSync, readFileSync } from "fs";
import { join } from "path";

const MONTH: Record<string, number> = {
  Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
  Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11,
};

function parsePlexTs(s: string): Date | null {
  // "Jun 14, 2026 07:29:39.685"
  const m = s.match(/^(\w{3})\s+(\d+),\s+(\d{4})\s+(\d+):(\d+):(\d+)\.(\d+)/);
  if (!m) return null;
  return new Date(
    Number(m[3]),
    MONTH[m[1]] ?? 0,
    Number(m[2]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
    Number(m[7]),
  );
}

interface TimelinePing {
  ts: Date;
  user: string;
  ratingKey: string;
  sessionKey: string;
  bufferedSecs: number;
  playbackSecs: number;
  state: string;
}

interface LogWarning {
  ts: Date;
  level: string;
  message: string;
}

export interface SessionSummary {
  sessionKey: string;
  user: string;
  ratingKey: string;
  firstSeen: string;
  lastSeen: string;
  durationMins: number;
  pingCount: number;
  minBufferedSecs: number;
  maxBufferedSecs: number;
  // Moments where buffered time dropped below threshold
  drops: Array<{ ts: string; bufferedSecs: number }>;
  // Errors/warnings that occurred within 60s of a buffer drop
  nearbyWarnings: Array<{ ts: string; level: string; message: string; secondsFromDrop: number }>;
}

export interface PlexDebugReport {
  windowHours: number;
  thresholdSecs: number;
  generatedAt: string;
  sessions: SessionSummary[];
  globalWarnings: Array<{ ts: string; level: string; message: string }>;
}

export function parsePlexLogs(opts: {
  logDir: string;
  windowHours?: number;
  thresholdSecs?: number;
}): PlexDebugReport {
  const { logDir, windowHours = 4, thresholdSecs = 30 } = opts;
  const cutoff = new Date(Date.now() - windowHours * 3600 * 1000);

  // Collect log files to scan: current + up to 5 rotated
  const logFiles: string[] = [];
  const main = join(logDir, "Plex Media Server.log");
  if (existsSync(main)) logFiles.push(main);
  for (let i = 1; i <= 5; i++) {
    const r = join(logDir, `Plex Media Server.${i}.log`);
    if (existsSync(r)) logFiles.push(r);
  }

  const pings: TimelinePing[] = [];
  const warnings: LogWarning[] = [];

  // Log line prefix: "Jun 14, 2026 07:29:39.685 [thread] LEVEL - body"
  const lineRe = /^(\w{3}\s+\d+,\s+\d{4}\s+[\d:.]+)\s+\[\d+\]\s+(\w+)\s+-\s+(.+)$/;

  for (const file of logFiles) {
    let text: string;
    try {
      text = readFileSync(file, "utf-8");
    } catch {
      continue;
    }

    for (const line of text.split("\n")) {
      const m = line.match(lineRe);
      if (!m) continue;

      const ts = parsePlexTs(m[1]);
      if (!ts || ts < cutoff) continue;

      const level = m[2];
      const body = m[3];

      // Parse timeline pings — they appear as Request lines with /:/timeline
      if (level === "DEBUG" && body.includes("/:/timeline?")) {
        const urlMatch = body.match(/GET \/:\/ ?timeline\?([^\s(]+)/);
        if (!urlMatch) continue;

        const qs = new URLSearchParams(urlMatch[1]);
        const bufferedTime = qs.get("bufferedTime");
        const ratingKey = qs.get("ratingKey");
        const playbackTime = qs.get("time");
        const state = qs.get("state");
        const playQueueItemId = qs.get("playQueueItemID");

        // Extract user from end of line: "Signed-in Token (username)"
        const userMatch = body.match(/Signed-in Token \(([^)]+)\)/);
        const user = userMatch ? userMatch[1] : "unknown";

        if (!bufferedTime || !ratingKey) continue;

        const sessionKey = `${user}/${ratingKey}/${playQueueItemId ?? "0"}`;
        pings.push({
          ts,
          user,
          ratingKey,
          sessionKey,
          bufferedSecs: Math.round(Number(bufferedTime)),
          playbackSecs: Math.round(Number(playbackTime ?? 0) / 1000),
          state: state ?? "unknown",
        });
        continue;
      }

      // Capture WARN and ERROR lines (skip common noisy ones)
      if (level === "WARN" || level === "ERROR") {
        const skip = [
          "QueryParser: Invalid field",
          "Missing X-Plex-Container-Size",
          "NAT: PMP",
          "com.plexapp.agents.none",
        ];
        if (skip.some((s) => body.includes(s))) continue;
        warnings.push({ ts, level, message: body });
      }
    }
  }

  // Group pings by session
  const sessionMap = new Map<string, TimelinePing[]>();
  for (const p of pings) {
    const list = sessionMap.get(p.sessionKey) ?? [];
    list.push(p);
    sessionMap.set(p.sessionKey, list);
  }

  const sessions: SessionSummary[] = [];

  for (const [key, sessionPings] of sessionMap) {
    sessionPings.sort((a, b) => a.ts.getTime() - b.ts.getTime());

    const first = sessionPings[0];
    const last = sessionPings[sessionPings.length - 1];
    const bufferedValues = sessionPings.map((p) => p.bufferedSecs);
    const minBuffered = Math.min(...bufferedValues);
    const maxBuffered = Math.max(...bufferedValues);

    const drops = sessionPings
      .filter((p) => p.bufferedSecs < thresholdSecs)
      .map((p) => ({ ts: p.ts.toISOString(), bufferedSecs: p.bufferedSecs }));

    // Correlate warnings: find any warning within ±60s of a drop
    const nearbyWarnings: SessionSummary["nearbyWarnings"] = [];
    if (drops.length > 0) {
      const dropTimes = drops.map((d) => new Date(d.ts).getTime());
      for (const w of warnings) {
        const wt = w.ts.getTime();
        for (const dt of dropTimes) {
          const delta = Math.round((wt - dt) / 1000);
          if (Math.abs(delta) <= 60) {
            nearbyWarnings.push({
              ts: w.ts.toISOString(),
              level: w.level,
              message: w.message,
              secondsFromDrop: delta,
            });
            break;
          }
        }
      }
      // Deduplicate by ts+message
      const seen = new Set<string>();
      nearbyWarnings.splice(0, nearbyWarnings.length, ...nearbyWarnings.filter((w) => {
        const k = `${w.ts}:${w.message}`;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      }));
      nearbyWarnings.sort((a, b) => a.ts.localeCompare(b.ts));
    }

    const durationMs = last.ts.getTime() - first.ts.getTime();
    sessions.push({
      sessionKey: key,
      user: first.user,
      ratingKey: first.ratingKey,
      firstSeen: first.ts.toISOString(),
      lastSeen: last.ts.toISOString(),
      durationMins: Math.round(durationMs / 60000),
      pingCount: sessionPings.length,
      minBufferedSecs: minBuffered,
      maxBufferedSecs: maxBuffered,
      drops,
      nearbyWarnings,
    });
  }

  // Sort sessions: most recently active first
  sessions.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));

  // Global warnings not correlated to any session
  const globalWarnings = warnings
    .map((w) => ({ ts: w.ts.toISOString(), level: w.level, message: w.message }))
    .sort((a, b) => b.ts.localeCompare(a.ts))
    .slice(0, 50);

  return {
    windowHours,
    thresholdSecs,
    generatedAt: new Date().toISOString(),
    sessions,
    globalWarnings,
  };
}
