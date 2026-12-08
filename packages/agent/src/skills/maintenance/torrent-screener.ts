/**
 * Torrent screener — polls Transmission and removes torrents that contain
 * executable files (.exe, .scr, etc.) posing as video content.
 *
 * These are invariably fake releases from malicious indexer poisoning.
 * Runs every 2 minutes. If a bad torrent is found it is removed with
 * delete-local-data=true and logged.
 */

import type { TransmissionClient } from "../media/transmission-client";

const BAD_EXTENSIONS = new Set([".exe", ".scr", ".bat", ".com", ".pif", ".vbs", ".msi"]);

const CHECK_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes

let intervalId: ReturnType<typeof setInterval> | null = null;
let transmission: TransmissionClient | null = null;

const removed: Array<{ id: number; name: string; files: string[]; removedAt: string }> = [];

export function startTorrentScreener(client: TransmissionClient) {
  transmission = client;
  if (intervalId) return; // already running
  intervalId = setInterval(runScreen, CHECK_INTERVAL_MS);
  // Run immediately on start
  runScreen().catch(() => {});
  console.log("[torrent-screener] Started — checking every 2 minutes");
}

export function stopTorrentScreener() {
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }
}

export function getScreenerStatus() {
  return {
    running: intervalId !== null,
    removedCount: removed.length,
    recentlyRemoved: removed.slice(-20),
  };
}

async function runScreen() {
  if (!transmission) return;

  let torrents: any[];
  try {
    torrents = await transmission.getTorrents(["id", "name", "files", "status", "percentDone"]);
  } catch (err) {
    console.error(`[torrent-screener] Failed to fetch torrent list: ${err}`);
    return;
  }

  const bad: Array<{ id: number; name: string; badFiles: string[] }> = [];

  for (const torrent of torrents) {
    const badFiles: string[] = [];
    for (const file of torrent.files ?? []) {
      const name: string = file.name ?? "";
      const dot = name.lastIndexOf(".");
      if (dot >= 0) {
        const ext = name.slice(dot).toLowerCase();
        if (BAD_EXTENSIONS.has(ext)) {
          badFiles.push(name);
        }
      }
    }
    // Only flag if we have the file list (metadata downloaded) and found bad files
    if (badFiles.length > 0) {
      bad.push({ id: torrent.id, name: torrent.name, badFiles });
    }
  }

  if (bad.length === 0) return;

  console.warn(`[torrent-screener] Found ${bad.length} torrent(s) with executable files — removing`);

  for (const t of bad) {
    console.warn(`[torrent-screener] Removing [${t.id}] "${t.name}" — bad files: ${t.badFiles.join(", ")}`);
    try {
      await transmission!.removeTorrent(t.id, true);
      removed.push({
        id: t.id,
        name: t.name,
        files: t.badFiles,
        removedAt: new Date().toISOString(),
      });
    } catch (err) {
      console.error(`[torrent-screener] Failed to remove [${t.id}]: ${err}`);
    }
  }
}
