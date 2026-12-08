import { beforeAll, describe, expect, test } from "bun:test";
import { createAiClient } from "../ai";
import { createDbUsageRecorder, recordAiUsage, setUsageRecorder, summarizeAiUsage } from "../ai-usage";
import { initDb } from "../db";

let db: ReturnType<typeof initDb>;

beforeAll(() => {
  process.env.DB_PATH = ":memory:";
  db = initDb();
  setUsageRecorder(createDbUsageRecorder(db));
});

describe("ai usage tracking", () => {
  test("summary groups calls by model and feature and counts errors", () => {
    recordAiUsage({ feature: "chat", provider: "anthropic", model: "claude-sonnet-4-5", inputTokens: 100, outputTokens: 50, status: "ok" });
    recordAiUsage({ feature: "chat", provider: "anthropic", model: "claude-sonnet-4-5", inputTokens: 10, outputTokens: 5, status: "ok" });
    recordAiUsage({ feature: "event:inform", provider: "anthropic", model: "claude-haiku-4-5", inputTokens: 0, outputTokens: 0, status: "error", errorMessage: "400" });

    const summary = summarizeAiUsage(db, 1);
    const chat = summary.byModelAndFeature.find((r) => r.feature === "chat");
    const event = summary.byModelAndFeature.find((r) => r.feature === "event:inform");

    expect(chat).toMatchObject({ model: "claude-sonnet-4-5", calls: 2, errors: 0, inputTokens: 110, outputTokens: 55 });
    expect(event).toMatchObject({ model: "claude-haiku-4-5", calls: 1, errors: 1 });
    expect(summary.totals.calls).toBe(3);
  });

  test("a failing recorder never breaks the caller", () => {
    setUsageRecorder(() => {
      throw new Error("db down");
    });
    expect(() =>
      recordAiUsage({ feature: "x", provider: "anthropic", model: "m", inputTokens: 0, outputTokens: 0, status: "ok" }),
    ).not.toThrow();
    setUsageRecorder(createDbUsageRecorder(db));
  });

  test("a failed model call is recorded as an error and still throws", async () => {
    const before = summarizeAiUsage(db, 1).totals.errors;
    const ai = createAiClient({ provider: "anthropic", apiKey: "invalid", model: "claude-haiku-4-5", baseURL: undefined });
    // No network in tests: the call fails, and that failure must be tracked.
    await expect(
      ai.complete({ feature: "test-feature", messages: [{ role: "user", content: "hi" }] }),
    ).rejects.toBeDefined();
    const after = summarizeAiUsage(db, 1);
    expect(after.totals.errors).toBe(before + 1);
    expect(after.byModelAndFeature.some((r) => r.feature === "test-feature" && r.errors === 1)).toBe(true);
  });
});
