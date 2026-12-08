import { gte, sql } from "drizzle-orm";
import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { aiUsage } from "./schema";

export interface AiUsageEntry {
  feature: string;
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  status: "ok" | "error";
  errorMessage?: string;
  durationMs?: number;
}

type Recorder = (entry: AiUsageEntry) => void;

let recorder: Recorder | null = null;

export function setUsageRecorder(fn: Recorder | null) {
  recorder = fn;
}

/** Record one LLM call. Never throws — tracking must not break the call itself. */
export function recordAiUsage(entry: AiUsageEntry) {
  try {
    recorder?.(entry);
  } catch (err) {
    console.error("[ai-usage] failed to record usage:", err);
  }
}

export function createDbUsageRecorder(db: BunSQLiteDatabase<any>): Recorder {
  return (entry) => {
    db.insert(aiUsage)
      .values({
        timestamp: new Date().toISOString(),
        feature: entry.feature,
        provider: entry.provider,
        model: entry.model,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        status: entry.status,
        errorMessage: entry.errorMessage?.slice(0, 500) ?? null,
        durationMs: entry.durationMs ?? null,
      })
      .run();
  };
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface AiUsageSummaryRow {
  model: string;
  feature: string;
  calls: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
}

export function summarizeAiUsage(db: BunSQLiteDatabase<any>, days: number) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const rows: AiUsageSummaryRow[] = db
    .select({
      model: aiUsage.model,
      feature: aiUsage.feature,
      calls: sql<number>`count(*)`,
      errors: sql<number>`sum(case when ${aiUsage.status} = 'error' then 1 else 0 end)`,
      inputTokens: sql<number>`coalesce(sum(${aiUsage.inputTokens}), 0)`,
      outputTokens: sql<number>`coalesce(sum(${aiUsage.outputTokens}), 0)`,
    })
    .from(aiUsage)
    .where(gte(aiUsage.timestamp, since))
    .groupBy(aiUsage.model, aiUsage.feature)
    .orderBy(sql`count(*) desc`)
    .all();

  const totals = rows.reduce(
    (t, r) => ({
      calls: t.calls + r.calls,
      errors: t.errors + r.errors,
      inputTokens: t.inputTokens + r.inputTokens,
      outputTokens: t.outputTokens + r.outputTokens,
    }),
    { calls: 0, errors: 0, inputTokens: 0, outputTokens: 0 },
  );

  return { since, days, totals, byModelAndFeature: rows };
}
