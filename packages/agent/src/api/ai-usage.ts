import { Hono } from "hono";
import type { Services } from "./types";
import { summarizeAiUsage } from "../services/ai-usage";

export function createAiUsageRouter(services: Pick<Services, "db">) {
  const router = new Hono();

  // GET /api/ai/usage?days=7 — LLM calls grouped by model and feature
  router.get("/ai/usage", (c) => {
    const parsed = Number(c.req.query("days") ?? 7);
    const days = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 365) : 7;
    return c.json(summarizeAiUsage(services.db, days));
  });

  return router;
}
