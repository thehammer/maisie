import { useState } from "react";
import type { NightlyStatus, NightlyChunk } from "@maisie/shared";
import { useApi } from "../hooks/useApi";

const API_BASE = "";

interface Props {
  pollInterval: number;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString([], { month: "short", day: "numeric" });
}

function formatDuration(ms: number): string {
  const totalMin = Math.round(ms / 60_000);
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

function chunkLabel(chunk: NightlyChunk): string {
  return chunk.is4k ? `${chunk.section} 4K` : chunk.section;
}

function ChunkRow({ chunk }: { chunk: NightlyChunk }) {
  // Bar tracks files actually cleaned vs total — skipped files don't inflate it.
  // A full bar means "everything that needed work is done", not "everything was skipped".
  const pct = chunk.total > 0 ? Math.round((chunk.cleaned / chunk.total) * 100) : 0;
  const active = chunk.pending > 0;

  return (
    <div style={{ marginBottom: "0.5rem" }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.72rem", marginBottom: "2px" }}>
        <span style={{ color: active ? "var(--text)" : "var(--text-muted)" }}>
          {chunkLabel(chunk)}
        </span>
        <span style={{ color: "var(--text-muted)" }}>
          {chunk.cleaned.toLocaleString()} / {chunk.total.toLocaleString()}
          {chunk.errored > 0 && (
            <span style={{ color: "var(--red)", marginLeft: "4px" }}>
              · {chunk.errored} err
            </span>
          )}
        </span>
      </div>
      <div style={{ height: "4px", background: "var(--border)", borderRadius: "2px", overflow: "hidden" }}>
        <div
          style={{
            height: "100%",
            width: `${pct}%`,
            background: active ? "var(--green)" : "var(--text-muted)",
            borderRadius: "2px",
            transition: "width 0.4s ease",
          }}
        />
      </div>
    </div>
  );
}

export function NightlyCard({ pollInterval }: Props) {
  const statusApi = useApi<NightlyStatus>("/api/maintenance/nightly/status", pollInterval);
  const [actionPending, setActionPending] = useState(false);
  const [lastAction, setLastAction] = useState<string | null>(null);

  const status = statusApi.data;
  if (!status) return null;

  async function post(path: string, label: string) {
    setActionPending(true);
    setLastAction(null);
    try {
      const res = await fetch(`${API_BASE}${path}`, { method: "POST" });
      const data = await res.json();
      if (data.ok) {
        setLastAction(label);
      } else {
        setLastAction(`Error: ${data.error}`);
      }
      statusApi.refresh();
    } catch (err) {
      setLastAction(`Error: ${err}`);
    }
    setActionPending(false);
  }

  const run = status.currentRun;

  const totalCleaned = run?.filesCleaned ?? 0;
  const totalErrored = run?.filesErrored ?? 0;
  const spaceSaved = run?.spaceRecoveredBytes ?? 0;

  const badgeClass = status.running
    ? (status.paused ? "badge-yellow" : "badge-green")
    : status.inWindow ? "badge-yellow" : "badge-muted";

  const badgeLabel = status.running
    ? (status.paused ? "PAUSED" : "ACTIVE")
    : status.inWindow ? "IN WINDOW" : "IDLE";

  // Hide Unknown (legacy rows without section metadata) unless they have pending work
  const chunks = (status.chunks ?? []).filter(c => c.section !== "Unknown" || c.pending > 0);

  return (
    <div className="card">
      <div className="card-header">
        <span className="card-title">Media Cleaning</span>
        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          {status.running && !status.paused && (
            <span style={{
              display: "inline-block", width: "7px", height: "7px",
              borderRadius: "50%", background: "var(--green)",
              animation: "pulse 1.5s ease-in-out infinite",
            }} />
          )}
          <span className={`card-badge ${badgeClass}`}>{badgeLabel}</span>
        </div>
      </div>

      {/* Current file */}
      {status.running && status.currentFile && (
        <div style={{ marginBottom: "0.5rem" }}>
          {status.currentSection && (
            <span style={{
              fontSize: "0.65rem", fontWeight: 600, letterSpacing: "0.04em",
              color: "var(--text-muted)", textTransform: "uppercase", marginRight: "6px",
            }}>
              {status.currentSection}
            </span>
          )}
          <span style={{ fontSize: "0.72rem", color: "var(--text)", wordBreak: "break-all" }}>
            {status.currentFile}
          </span>
        </div>
      )}

      {/* Run stats */}
      {status.running && run && (
        <>
          <div className="stat-row">
            <span className="stat-label">This run</span>
            <span className="stat-value">
              {totalCleaned} cleaned
              {spaceSaved > 0 && ` · ${formatBytes(spaceSaved)} saved`}
              {totalErrored > 0 && (
                <span style={{ color: "var(--red)" }}> · {totalErrored} errors</span>
              )}
            </span>
          </div>
          <div className="stat-row">
            <span className="stat-label">Started</span>
            <span className="stat-value">{formatTime(run.startedAt)}</span>
          </div>
          {(() => {
            const processed = totalCleaned + totalErrored;
            const elapsedMs = Date.now() - new Date(run.startedAt).getTime();
            const totalPending = chunks.reduce((sum, c) => sum + c.pending, 0);
            const rate = processed > 0 && elapsedMs > 0 ? processed / elapsedMs : 0;
            const etaMs = rate > 0 && totalPending > 0 ? totalPending / rate : null;
            if (etaMs === null || processed < 10) return null;
            const doneAt = new Date(Date.now() + etaMs);
            return (
              <div className="stat-row">
                <span className="stat-label">Est. done</span>
                <span className="stat-value">
                  {doneAt.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}
                  <span style={{ color: "var(--text-muted)" }}> · {formatDuration(etaMs)} left</span>
                </span>
              </div>
            );
          })()}
        </>
      )}

      {/* Chunk progress */}
      {chunks.length > 0 && (
        <>
          <div className="card-divider" />
          <div className="card-section-title" style={{ marginBottom: "0.5rem" }}>Queue</div>
          {chunks.map((chunk) => (
            <ChunkRow key={`${chunk.section}-${chunk.priority}`} chunk={chunk} />
          ))}
        </>
      )}

      {/* Recent runs */}
      {status.recentRuns.length > 0 && (
        <>
          <div className="card-divider" />
          <div className="card-section-title">Recent</div>
          {status.recentRuns
            .filter((r) => r.status !== "running")
            .slice(0, 3)
            .map((r) => (
              <div key={r.id} className="list-item">
                <div className="list-item-text">
                  <div className="list-item-title">
                    {formatDate(r.startedAt)} — {r.filesCleaned} cleaned
                    {r.filesErrored > 0 && `, ${r.filesErrored} errors`}
                  </div>
                  <div className="list-item-sub">
                    {r.status === "completed" ? "Completed" : r.status === "stopped" ? "Stopped" : r.status}
                    {r.spaceRecoveredBytes > 0 && ` · ${formatBytes(r.spaceRecoveredBytes)} saved`}
                  </div>
                </div>
              </div>
            ))}
        </>
      )}

      {/* Controls */}
      <div className="card-divider" />
      <div style={{ display: "flex", gap: "8px", padding: "8px 0" }}>
        {!status.running ? (
          <button className="card-btn" onClick={() => post("/api/maintenance/nightly/start", "Started")} disabled={actionPending}>
            {actionPending ? "Starting..." : "Run Now"}
          </button>
        ) : status.paused ? (
          <>
            <button className="card-btn" onClick={() => post("/api/maintenance/nightly/resume", "Resumed")} disabled={actionPending}>
              {actionPending ? "..." : "Resume"}
            </button>
            <button className="card-btn" style={{ opacity: 0.7 }} onClick={() => post("/api/maintenance/nightly/stop", "Stopping...")} disabled={actionPending}>
              Stop
            </button>
          </>
        ) : (
          <>
            <button className="card-btn" onClick={() => post("/api/maintenance/nightly/pause", "Pausing after current file...")} disabled={actionPending}>
              {actionPending ? "..." : "Pause"}
            </button>
            <button className="card-btn" style={{ opacity: 0.7 }} onClick={() => post("/api/maintenance/nightly/stop", "Stopping after current file...")} disabled={actionPending}>
              Stop
            </button>
          </>
        )}
      </div>

      {lastAction && (
        <div style={{ fontSize: "0.72rem", color: "var(--text-muted)", padding: "0 0 4px" }}>
          {lastAction}
        </div>
      )}
    </div>
  );
}
