import { useEffect } from "react";
import { useApi } from "../hooks/useApi";

/** Shape of the bridge's /health report (packages/homekit-protect/src/health.ts), or `{ status: "down" }` when unreachable. */
export interface HomekitProtectHealth {
  status: "ok" | "degraded" | "down";
  protect?: { state: string; cooldownSeconds: number };
  hap?: { paired: boolean; port: number };
  accessories?: number;
  accessoriesNotResponding?: number;
  activeStreams?: number;
}

interface Props {
  pollInterval: number;
  /** Bumped by the dashboard when the bridge publishes on its MQTT status topic. */
  nudge?: number;
}

const PROTECT_LABELS: Record<string, string> = {
  ok: "Connected",
  connecting: "Connecting",
  cooldown: "Login cooldown",
  auth_failed: "Login failed",
  unreachable: "Unreachable",
};

function formatCooldown(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

/** Presentational part, kept free of hooks so each state can be rendered in tests. */
export function HomekitProtectView({ health }: { health: HomekitProtectHealth }) {
  const down = health.status === "down";
  const badge = down ? "DOWN" : health.status === "ok" ? "OK" : "DEGRADED";
  const badgeClass = down ? "badge-red" : health.status === "ok" ? "badge-green" : "badge-yellow";
  const protectState = health.protect?.state ?? "unknown";
  const cooldown = health.protect?.cooldownSeconds ?? 0;
  const notResponding = health.accessoriesNotResponding ?? 0;

  return (
    <div className="card">
      <div className="card-header">
        <span className="card-title">HomeKit Protect</span>
        <span className={`card-badge ${badgeClass}`}>{badge}</span>
      </div>
      {down ? (
        <div className="stat-row">
          <span className="stat-label">Bridge</span>
          <span className="stat-value">Not responding</span>
        </div>
      ) : (
        <>
          <div className="stat-row">
            <span className="stat-label">Paired</span>
            <span className="stat-value">{health.hap?.paired ? "Yes" : "No"}</span>
          </div>
          <div className="stat-row">
            <span className="stat-label">Protect</span>
            <span className="stat-value">
              {PROTECT_LABELS[protectState] ?? protectState}
              {protectState === "cooldown" && cooldown > 0 && ` (${formatCooldown(cooldown)})`}
            </span>
          </div>
          <div className="stat-row">
            <span className="stat-label">Accessories</span>
            <span className="stat-value">{health.accessories ?? 0}</span>
          </div>
          {notResponding > 0 && (
            <div className="stat-row">
              <span className="stat-label" style={{ color: "var(--red)" }}>Not responding</span>
              <span className="stat-value" style={{ color: "var(--red)" }}>{notResponding}</span>
            </div>
          )}
          <div className="stat-row">
            <span className="stat-label">Active streams</span>
            <span className="stat-value">{health.activeStreams ?? 0}</span>
          </div>
        </>
      )}
    </div>
  );
}

export function HomekitProtectCard({ pollInterval, nudge = 0 }: Props) {
  const api = useApi<HomekitProtectHealth>("/api/protect/homekit", pollInterval);
  const { refresh } = api;

  useEffect(() => {
    if (nudge > 0) refresh();
  }, [nudge, refresh]);

  // The agent proxy answers { status: "down" } when the bridge is unreachable; an agent error shows the same.
  const health: HomekitProtectHealth = api.data ?? { status: "down" };
  if (!api.data && api.loading) return null;
  return <HomekitProtectView health={health} />;
}
