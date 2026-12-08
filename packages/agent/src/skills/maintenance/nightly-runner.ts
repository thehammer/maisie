/**
 * Nightly Maintenance Runner — automated media library cleaning during a
 * configurable overnight window.
 *
 * Responsibilities:
 * 1. Scan Plex movie + TV libraries for files needing cleaning
 * 2. Process files sequentially: convert to MKV, strip metadata, embed subs
 * 3. HEVC encode h264 files via NVENC GPU (if enabled)
 * 4. Update Plex DB paths when extensions change
 * 5. Track progress in SQLite, publish via MQTT
 *
 * Workflow: cleanFile → verify → replace → hevcEncode (if h264) → update Plex DB
 */

import { stat, rename, unlink } from "fs/promises";
import { basename, dirname, extname, join } from "path";
import { eq, desc, asc, sql } from "drizzle-orm";
import { nightlyRuns, nightlyFiles } from "../../services/schema";
import { publish } from "../../services/mqtt";
import { TOPICS } from "../../topics";
import { probeFile, cleanFile } from "../media/media-cleaner";
import { notifyArrFileRenamed } from "./arr-notifier";
import type { createDsmClient } from "../synology/dsm-client";
import Database from "bun:sqlite";

// ── Types ────────────────────────────────────────────────────────────

type Db = ReturnType<typeof import("../../services/db").initDb>;
type Dsm = ReturnType<typeof createDsmClient>;

interface NightlyChunk {
  section: string;
  priority: number;
  is4k: boolean;
  pending: number;
  cleaned: number;
  errored: number;
  skipped: number;
  total: number;
}

interface NightlyConfig {
  db: Db;
  dsm: Dsm | null;
  windowStart: number;   // hour (0-23), default 23
  windowEnd: number;     // hour (0-23), default 5
  moviePaths: string[];
  tvPaths: string[];
  hevcEnabled?: boolean;
  hevcQueuePath?: string; // Path to write h264 file queue for the HEVC bash script
  plexDbPath?: string;    // Path to Plex SQLite DB for path updates
  plexMediaPrefix?: string;    // Container path prefix (e.g. /media/)
  plexHostPrefix?: string;     // Host path prefix (e.g. /mnt/nas/plex-library/)
}

const MEDIA_EXTENSIONS = new Set([
  ".mkv", ".mp4", ".m4v", ".avi", ".wmv", ".flv", ".mov", ".ts", ".webm",
]);

// ── Section / priority ───────────────────────────────────────────────

const MEDIA_ROOT = "/mnt/nas/plex-library/";

const SECTION_PRIORITY: Record<string, number> = {
  "Cartoons":         10,
  "TV Shows":         20,
  "Movies":           30,
  "Concerts & Shows": 40,
  "Anime":            50,
};

function getSectionMeta(filePath: string): { section: string; priority: number } {
  const relative = filePath.startsWith(MEDIA_ROOT)
    ? filePath.slice(MEDIA_ROOT.length)
    : filePath;
  const section = relative.split("/")[0] || "Unknown";
  const lower = filePath.toLowerCase();
  const is4k = lower.includes("2160p") || lower.includes(".4k.") || lower.includes(" 4k.") || lower.includes("uhd");
  const base = SECTION_PRIORITY[section] ?? 60;
  return { section, priority: base + (is4k ? 100 : 0) };
}

// ── State ────────────────────────────────────────────────────────────

let config: NightlyConfig | null = null;
let running = false;
let stopping = false;
let paused = false;
let manualRun = false; // true when started via manualStart() — immune to window close
let currentFile: string | null = null;
let currentRunId: number | null = null;
let totalFiles = 0;
let processedFiles = 0;
let checkInterval: ReturnType<typeof setInterval> | null = null;
let lastRunDate: string | null = null; // "YYYY-MM-DD" — prevents re-running in same window

// ── Public API ───────────────────────────────────────────────────────

export const NIGHTLY_DISABLED_REASON =
  "Nightly runner disabled (NIGHTLY_ENABLED=false); Shepherd owns media conversion";

/** Enabled unless NIGHTLY_ENABLED is false/0/off (case-insensitive). Read live so it is easy to test. */
export function isNightlyEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env.NIGHTLY_ENABLED?.trim().toLowerCase();
  return !(v === "false" || v === "0" || v === "off");
}

/**
 * Queue a specific file for immediate cleaning at the front of the queue.
 * Called by the Sonarr/Radarr webhook handler when a new file is imported.
 * Priority 0 ensures it jumps ahead of the backlog.
 */
export async function queueFileNow(hostPath: string): Promise<void> {
  if (!isNightlyEnabled()) {
    console.log(`[nightly] Disabled — ignoring webhook file: ${hostPath}`);
    return;
  }
  if (!config) throw new Error("Nightly runner not configured");
  const { db } = config;

  const { section, priority } = getSectionMeta(hostPath);

  let sizeBytes: number | undefined;
  try { sizeBytes = (await stat(hostPath)).size; } catch {}

  db.insert(nightlyFiles)
    .values({
      filePath: hostPath,
      status: "pending",
      section,
      priority: 0, // front of queue
      originalSizeBytes: sizeBytes,
    })
    .onConflictDoUpdate({
      target: nightlyFiles.filePath,
      set: { status: "pending", priority: 0, originalSizeBytes: sizeBytes },
    })
    .run();

  console.log(`[nightly] Webhook-queued: ${hostPath} (section: ${section})`);
}

export function initNightly(cfg: NightlyConfig) {
  if (!isNightlyEnabled()) {
    console.log("  ⚠ Nightly runner DISABLED (NIGHTLY_ENABLED=false); Shepherd owns media conversion");
    return;
  }
  config = cfg;

  // Mark any runs that were left in "running" state from a previous crash
  // (container killed mid-run, unhandled error, etc.)
  const orphanedInfo = cfg.db
    .select({ id: nightlyRuns.id })
    .from(nightlyRuns)
    .where(eq(nightlyRuns.status, "running"))
    .all();
  if (orphanedInfo.length > 0) {
    cfg.db
      .update(nightlyRuns)
      .set({ stoppedAt: new Date().toISOString(), status: "error" })
      .where(eq(nightlyRuns.status, "running"))
      .run();
    console.log(`[nightly] Marked ${orphanedInfo.length} orphaned run(s) as error`);
  }

  // Check every 60 seconds if we should start/stop
  checkInterval = setInterval(checkWindow, 60_000);

  // Also check immediately
  checkWindow();

  console.log(
    `  ✓ Nightly runner initialized (window: ${cfg.windowStart}:00–${cfg.windowEnd}:00)`,
  );
}

export function stopNightly() {
  if (checkInterval) {
    clearInterval(checkInterval);
    checkInterval = null;
  }
}

export async function manualStart(): Promise<{ started: boolean; reason?: string }> {
  if (!isNightlyEnabled()) return { started: false, reason: NIGHTLY_DISABLED_REASON };
  if (!config) return { started: false, reason: "Not configured" };
  if (running) return { started: false, reason: "Already running" };

  // Start regardless of window; mark as manual so checkWindow won't kill it
  manualRun = true;
  startRun().catch((err) => console.error("[nightly] Manual run failed:", err));
  return { started: true };
}

export async function manualStop(): Promise<{ stopped: boolean; reason?: string }> {
  if (!running) return { stopped: false, reason: "Not running" };

  stopping = true;
  console.log("[nightly] Manual stop requested — finishing current file...");
  return { stopped: true };
}

export function manualPause(): { ok: boolean; reason?: string } {
  if (!running) return { ok: false, reason: "Not running" };
  if (paused) return { ok: false, reason: "Already paused" };
  paused = true;
  console.log("[nightly] Paused — finishing current file then holding...");
  return { ok: true };
}

export function manualResume(): { ok: boolean; reason?: string } {
  if (!paused) return { ok: false, reason: "Not paused" };
  paused = false;
  console.log("[nightly] Resumed");
  return { ok: true };
}

export function getStatus() {
  const enabled = isNightlyEnabled();
  if (!config) {
    return {
      enabled,
      running: false,
      paused: false,
      currentRun: null,
      currentFile: null,
      currentSection: null as string | null,
      totalFiles: 0,
      processedFiles: 0,
      windowStart: 23,
      windowEnd: 5,
      inWindow: false,
      recentRuns: [],
      chunks: [] as NightlyChunk[],
    };
  }

  const now = new Date();
  const hour = now.getHours();

  let currentRun = null;
  if (currentRunId) {
    currentRun = config.db
      .select()
      .from(nightlyRuns)
      .where(eq(nightlyRuns.id, currentRunId))
      .get() || null;
  }

  const recentRuns = config.db
    .select()
    .from(nightlyRuns)
    .orderBy(desc(nightlyRuns.id))
    .limit(5)
    .all();

  // Build chunk breakdown
  const rows = config.db
    .select({
      section: nightlyFiles.section,
      priority: nightlyFiles.priority,
      status: nightlyFiles.status,
      count: sql<number>`COUNT(*)`,
    })
    .from(nightlyFiles)
    .groupBy(nightlyFiles.section, nightlyFiles.priority, nightlyFiles.status)
    .all();

  const chunkMap = new Map<string, NightlyChunk>();
  for (const row of rows) {
    const key = `${row.section}|${row.priority}`;
    if (!chunkMap.has(key)) {
      chunkMap.set(key, {
        section: row.section ?? "Unknown",
        priority: row.priority ?? 999,
        is4k: (row.priority ?? 0) >= 100,
        pending: 0, cleaned: 0, errored: 0, skipped: 0, total: 0,
      });
    }
    const chunk = chunkMap.get(key)!;
    const n = row.count;
    chunk.total += n;
    if (row.status === "pending") chunk.pending += n;
    else if (row.status === "cleaned") chunk.cleaned += n;
    else if (row.status === "error") chunk.errored += n;
    else if (row.status === "skipped") chunk.skipped += n;
  }
  const chunks = [...chunkMap.values()].sort((a, b) => a.priority - b.priority);

  const currentMeta = currentFile ? getSectionMeta(currentFile) : null;

  return {
    enabled,
    running,
    paused,
    currentRun,
    currentFile: currentFile ? basename(currentFile) : null,
    currentSection: currentMeta?.section ?? null,
    totalFiles,
    processedFiles,
    windowStart: config.windowStart,
    windowEnd: config.windowEnd,
    inWindow: isInWindow(hour, config.windowStart, config.windowEnd),
    recentRuns,
    chunks,
  };
}

// ── Window logic ─────────────────────────────────────────────────────

function isInWindow(hour: number, start: number, end: number): boolean {
  if (start > end) {
    // Wraps midnight: e.g. 23–5 means 23,0,1,2,3,4
    return hour >= start || hour < end;
  }
  return hour >= start && hour < end;
}

function currentWindowDate(): string {
  const now = new Date();
  return (config && now.getHours() < config.windowEnd)
    ? new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
    : now.toISOString().slice(0, 10);
}

function checkWindow() {
  if (!config || !isNightlyEnabled()) return;

  const now = new Date();
  const hour = now.getHours();
  const inWindow = isInWindow(hour, config.windowStart, config.windowEnd);

  if (inWindow && !running) {
    // Use the "window date" — for overnight windows (e.g. 23–5), the run
    // belongs to the day the window opened. If we're past midnight but still
    // in window, attribute to yesterday so we don't re-run the same night.
    const windowDate = currentWindowDate();

    if (lastRunDate === windowDate) return; // already ran tonight

    startRun().catch((err) => {
      console.error("[nightly] Failed to start:", err);
    });
  }

  if (!inWindow && running && !manualRun) {
    console.log("[nightly] Window closed — requesting stop...");
    stopping = true;
  }
}

// ── Run lifecycle ────────────────────────────────────────────────────

async function startRun() {
  if (!config || running || !isNightlyEnabled()) return;

  running = true;
  stopping = false;
  currentFile = null;
  totalFiles = 0;
  processedFiles = 0;

  const { db, moviePaths, tvPaths } = config;

  console.log("[nightly] Starting maintenance run...");

  // Create run record
  const result = db
    .insert(nightlyRuns)
    .values({
      startedAt: new Date().toISOString(),
      status: "running",
    })
    .returning({ id: nightlyRuns.id })
    .get();

  currentRunId = result.id;
  publishStatus();

  try {
    // Scan libraries and build work queue
    let moviesScanned = 0;
    let tvScanned = 0;

    for (const moviePath of moviePaths) {
      const count = await scanDirectory(moviePath, currentRunId);
      moviesScanned += count;
    }

    for (const tvPath of tvPaths) {
      const count = await scanDirectory(tvPath, currentRunId);
      tvScanned += count;
    }

    // Update run record with scan counts
    db.update(nightlyRuns)
      .set({ moviesScanned, tvScanned })
      .where(eq(nightlyRuns.id, currentRunId))
      .run();

    // Count pending files for this run
    const pendingFiles = db
      .select()
      .from(nightlyFiles)
      .where(eq(nightlyFiles.status, "pending"))
      .all();

    totalFiles = pendingFiles.length;
    console.log(`[nightly] Scanned ${moviesScanned} movies, ${tvScanned} TV files. ${totalFiles} need cleaning.`);
    publishStatus();

    // Process files sequentially
    await processQueue(db);
  } catch (err) {
    console.error("[nightly] Run failed with unhandled error:", err);
    db.update(nightlyRuns)
      .set({
        stoppedAt: new Date().toISOString(),
        status: "error",
      })
      .where(eq(nightlyRuns.id, currentRunId!))
      .run();
    // A failed scheduled run counts as this window's attempt; otherwise
    // checkWindow() would retry every minute for the rest of the window.
    if (!manualRun) lastRunDate = currentWindowDate();
    running = false;
    stopping = false;
    paused = false;
    manualRun = false;
    currentFile = null;
    currentRunId = null;
    totalFiles = 0;
    processedFiles = 0;
    publishStatus();
    return;
  }

  // Finalize
  await finishRun(db);
}

async function scanDirectory(dirPath: string, runId: number): Promise<number> {
  if (!config) return 0;
  const { db } = config;

  let count = 0;
  const glob = new Bun.Glob("**/*");

  for await (const entry of glob.scan({ cwd: dirPath })) {
    if (stopping) break;

    const ext = extname(entry).toLowerCase();
    if (!MEDIA_EXTENSIONS.has(ext)) continue;

    const filePath = join(dirPath, entry);

    // Skip if already processed (idempotent)
    const existing = db
      .select()
      .from(nightlyFiles)
      .where(eq(nightlyFiles.filePath, filePath))
      .get();

    if (existing && (existing.status === "cleaned" || existing.status === "skipped" || existing.status === "pending")) {
      continue;
    }

    const { section, priority } = getSectionMeta(filePath);

    // Non-MKV files always need work — queue without probing (saves ~1s/file over NFS)
    if (ext !== ".mkv") {
      let sizeBytes: number | undefined;
      try { sizeBytes = (await stat(filePath)).size; } catch {}
      db.insert(nightlyFiles)
        .values({ filePath, status: "pending", section, priority, originalSizeBytes: sizeBytes, runId })
        .onConflictDoUpdate({
          target: nightlyFiles.filePath,
          set: { status: "pending", section, priority, originalSizeBytes: sizeBytes, runId },
        })
        .run();
      count++;
      if (count % 100 === 0) {
        console.log(`[nightly] Scanned ${count} files in ${dirPath}...`);
      }
      continue;
    }

    // MKV files: probe to check for garbage tags / external subs / HEVC need
    try {
      const probe = await probeFile(filePath);

      const videoCodec = probe.videoStreams[0]?.codecName;
      const needsHevc = config?.hevcEnabled && videoCodec === "h264";
      const needsWork =
        probe.garbageTags.length > 0 ||
        probe.externalSubs.length > 0 ||
        needsHevc;

      if (!needsWork) {
        db.insert(nightlyFiles)
          .values({
            filePath, status: "skipped", section, priority,
            originalSizeBytes: probe.sizeBytes,
            processedAt: new Date().toISOString(), runId,
          })
          .onConflictDoUpdate({
            target: nightlyFiles.filePath,
            set: { status: "skipped", section, priority, processedAt: new Date().toISOString(), runId },
          })
          .run();
      } else {
        db.insert(nightlyFiles)
          .values({
            filePath, status: "pending", section, priority,
            originalSizeBytes: probe.sizeBytes, runId,
          })
          .onConflictDoUpdate({
            target: nightlyFiles.filePath,
            set: { status: "pending", section, priority, originalSizeBytes: probe.sizeBytes, runId },
          })
          .run();
      }
    } catch (err) {
      console.error(`[nightly] Probe failed for ${entry}: ${err}`);
    }

    count++;
    if (count % 100 === 0) {
      console.log(`[nightly] Scanned ${count} files in ${dirPath}...`);
    }
  }

  return count;
}

async function processQueue(db: Db) {
  while (!stopping) {
    // Pause: hold between files without stopping the run
    while (paused && !stopping) {
      await Bun.sleep(2_000);
    }
    if (stopping) break;

    // Fetch next pending file — lowest priority first, then smallest file
    const next = db
      .select()
      .from(nightlyFiles)
      .where(eq(nightlyFiles.status, "pending"))
      .orderBy(asc(nightlyFiles.priority), asc(nightlyFiles.originalSizeBytes))
      .limit(1)
      .get();

    if (!next) break; // Queue empty

    currentFile = next.filePath;
    const fileName = basename(next.filePath);

    try {
      console.log(`[nightly] Cleaning ${fileName}...`);

      const result = await cleanFile(next.filePath, {
        embedExternalSubs: true,
        setDefaultAudio: true,
        removeAttachments: true,
      });

      // Verify the output file is valid
      const outputProbe = await probeFile(result.outputPath);
      if (!outputProbe.videoStreams.length) {
        throw new Error("Output file has no video streams — aborting replacement");
      }

      // Replace original with cleaned version
      const originalPath = next.filePath;
      const dir = dirname(originalPath);
      const base = basename(originalPath, extname(originalPath));
      const finalPath = join(dir, `${base}.mkv`);

      // If original is not .mkv, we'll write to a new .mkv path
      // and remove the original non-mkv file
      if (originalPath !== finalPath) {
        await rename(result.outputPath, finalPath);
        try {
          await unlink(originalPath);
        } catch {}
      } else {
        // Same extension — atomic-ish replace
        const backupPath = originalPath + ".bak";
        await rename(originalPath, backupPath);
        await rename(result.outputPath, originalPath);
        try {
          await unlink(backupPath);
        } catch {}
      }

      // Delete external subtitle files that were embedded
      if (result.subsEmbedded > 0) {
        const dir2 = dirname(next.filePath);
        const subExts = [".srt", ".ass", ".ssa", ".sub", ".idx", ".sup"];
        for (const subExt of subExts) {
          for (const pattern of [
            join(dir2, `${base}${subExt}`),
            join(dir2, `${base}.en${subExt}`),
            join(dir2, `${base}.eng${subExt}`),
            join(dir2, `${base}.english${subExt}`),
            join(dir2, `${base}.en.forced${subExt}`),
            join(dir2, `${base}.eng.forced${subExt}`),
          ]) {
            try {
              await stat(pattern);
              await unlink(pattern);
              console.log(`[nightly] Deleted embedded sub: ${basename(pattern)}`);
            } catch {}
          }
        }
      }

      // Update Plex DB path if extension changed (e.g. .mp4 → .mkv)
      if (originalPath !== finalPath && config?.plexDbPath) {
        updatePlexDbPath(originalPath, finalPath);
      }

      // Notify Radarr/Sonarr so they re-link the renamed file immediately
      notifyArrFileRenamed(originalPath, finalPath, next.section ?? "").catch(() => {});

      // Queue for HEVC encoding if enabled and file is h264
      if (config?.hevcEnabled && !stopping && config.hevcQueuePath) {
        const postCleanProbe = await probeFile(finalPath);
        const videoCodec = postCleanProbe.videoStreams[0]?.codecName;

        if (videoCodec === "h264") {
          try {
            const { appendFile } = await import("fs/promises");
            await appendFile(config.hevcQueuePath, `${postCleanProbe.sizeBytes}|${finalPath}\n`);
            console.log(`[nightly] Queued for HEVC: ${basename(finalPath)} (${postCleanProbe.sizeGB}GB)`);
          } catch (err) {
            console.error(`[nightly] Failed to queue for HEVC:`, err);
          }
        }
      }

      // Calculate space saved
      let cleanedSize = 0;
      try {
        const finalStat = await stat(finalPath);
        cleanedSize = finalStat.size;
      } catch {}

      const spaceSaved = (next.originalSizeBytes || 0) - cleanedSize;
      const allActions = [...result.actions];

      // Update file record — DELETE + upsert to avoid PK collision when extension changes
      if (next.filePath !== finalPath) {
        db.delete(nightlyFiles).where(eq(nightlyFiles.filePath, next.filePath)).run();
      }
      db.insert(nightlyFiles)
        .values({
          filePath: finalPath,
          status: "cleaned",
          section: next.section,
          priority: next.priority,
          originalSizeBytes: next.originalSizeBytes,
          cleanedSizeBytes: cleanedSize,
          actions: JSON.stringify(allActions),
          processedAt: new Date().toISOString(),
          runId: next.runId ?? currentRunId,
        })
        .onConflictDoUpdate({
          target: nightlyFiles.filePath,
          set: {
            status: "cleaned",
            cleanedSizeBytes: cleanedSize,
            actions: JSON.stringify(allActions),
            processedAt: new Date().toISOString(),
          },
        })
        .run();

      // Update run totals
      if (currentRunId) {
        const run = db.select().from(nightlyRuns).where(eq(nightlyRuns.id, currentRunId)).get();
        if (run) {
          db.update(nightlyRuns)
            .set({
              filesCleaned: (run.filesCleaned || 0) + 1,
              spaceRecoveredBytes: (run.spaceRecoveredBytes || 0) + Math.max(0, spaceSaved),
            })
            .where(eq(nightlyRuns.id, currentRunId))
            .run();
        }
      }

      processedFiles++;
      console.log(
        `[nightly] Done ${fileName} (${allActions.length} actions, ` +
        `${spaceSaved > 0 ? `saved ${formatBytes(spaceSaved)}` : "no size change"})`,
      );
    } catch (err) {
      console.error(`[nightly] Error cleaning ${fileName}:`, err);

      db.update(nightlyFiles)
        .set({
          status: "error",
          errorMessage: String(err),
          processedAt: new Date().toISOString(),
        })
        .where(eq(nightlyFiles.filePath, next.filePath))
        .run();

      if (currentRunId) {
        const run = db.select().from(nightlyRuns).where(eq(nightlyRuns.id, currentRunId)).get();
        if (run) {
          db.update(nightlyRuns)
            .set({ filesErrored: (run.filesErrored || 0) + 1 })
            .where(eq(nightlyRuns.id, currentRunId))
            .run();
        }
      }

      processedFiles++;

      // Clean up any leftover .cleaned.mkv file
      try {
        const cleanedPath = next.filePath.replace(/\.[^.]+$/, ".cleaned.mkv");
        await unlink(cleanedPath);
      } catch {}
    }

    // Publish progress every 10 files
    if (processedFiles % 10 === 0) {
      publishStatus();
    }
  }

  currentFile = null;
}

async function finishRun(db: Db) {
  // Update run record
  const finalStatus = stopping ? "stopped" : "completed";
  if (currentRunId) {
    db.update(nightlyRuns)
      .set({
        stoppedAt: new Date().toISOString(),
        status: finalStatus,
      })
      .where(eq(nightlyRuns.id, currentRunId))
      .run();
  }

  console.log(`[nightly] Run ${finalStatus}. Cleaned ${processedFiles} files.`);

  // Mark window as done so we don't re-run tonight
  lastRunDate = currentWindowDate();

  running = false;
  stopping = false;
  paused = false;
  manualRun = false;
  currentFile = null;
  currentRunId = null;
  totalFiles = 0;
  processedFiles = 0;

  publishStatus();
}

// ── Helpers ──────────────────────────────────────────────────────────

function publishStatus() {
  try {
    const status = getStatus();
    publish(TOPICS.system.nightly.status, status);
  } catch {}
}

function updatePlexDbPath(oldHostPath: string, newHostPath: string) {
  if (!isNightlyEnabled()) return;
  if (!config?.plexDbPath || !config.plexMediaPrefix || !config.plexHostPrefix) return;

  const oldContainerPath = oldHostPath.replace(config.plexHostPrefix, config.plexMediaPrefix);
  const newContainerPath = newHostPath.replace(config.plexHostPrefix, config.plexMediaPrefix);

  if (oldContainerPath === newContainerPath) return;

  try {
    const plexDb = new Database(config.plexDbPath);
    plexDb.exec("PRAGMA busy_timeout = 5000");
    const stmt = plexDb.prepare(
      "UPDATE media_parts SET file = ? WHERE file = ?",
    );
    const result = stmt.run(newContainerPath, oldContainerPath);
    if (result.changes > 0) {
      console.log(`[nightly] Plex DB: updated path (${result.changes} row(s))`);
    }
    plexDb.close();
  } catch (err) {
    console.error(`[nightly] Plex DB update failed:`, err);
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
