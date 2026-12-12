/**
 * What Maisie actually sends to the Claude 5.x models. The 5.x models reject temperature/top_p/top_k, manual thinking budgets and
 * forced tool use, so these tests capture the HTTP request bodies (fetch is the boundary) and assert none of those appear, while
 * adaptive thinking, effort and native structured output do.
 */

import { describe, test, expect } from "bun:test";
import { z } from "zod";
import { createAiClient } from "../ai";
import { createAnthropicClient } from "../anthropic";
import { MODELS } from "../models";

type Body = Record<string, any>;

function recorder(text: string, extra: Partial<Body> = {}) {
  const bodies: Body[] = [];
  const stub = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(
      JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: bodies.at(-1)?.model,
        content: [{ type: "text", text }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5 },
        ...extra,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  return { bodies, stub };
}

const schema = z.object({ tags: z.array(z.string()) });

describe("model IDs", () => {
  test("are the current Sonnet and Haiku, with no date suffix", () => {
    expect(MODELS.sonnet).toBe("claude-sonnet-5-5");
    expect(MODELS.haiku).toBe("claude-haiku-5-5");
  });
});

describe("AiClient requests to Anthropic", () => {
  test("generate: no temperature, low effort, native structured output, no forced tool", async () => {
    const { bodies, stub } = recorder('{"tags":["Fantasy"]}');
    const ai = createAiClient({ provider: "anthropic", apiKey: "k", fetch: stub });

    const out = await ai.generate({
      schema,
      model: MODELS.haiku,
      system: "classify",
      messages: [{ role: "user", content: "Title: x" }],
      maxTokens: 1024,
      temperature: 0, // a caller may still pass it; Anthropic must never see it
    });

    expect(out).toEqual({ tags: ["Fantasy"] });
    const body = bodies[0]!;
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("top_p");
    expect(body).not.toHaveProperty("top_k");
    expect(body.output_config?.effort).toBe("low");
    expect(body.output_config?.format?.type).toBe("json_schema");
    expect(body.tool_choice).toBeUndefined(); // forced tool use is rejected by the 5.x models
    expect(body.thinking?.type).not.toBe("enabled");
    expect(body.thinking?.budget_tokens).toBeUndefined();
  });

  test("generate with thinking: adaptive thinking on Sonnet, effort medium, no budget and no temperature", async () => {
    const { bodies, stub } = recorder('{"tags":["Mystery"]}');
    const ai = createAiClient({ provider: "anthropic", apiKey: "k", fetch: stub });

    await ai.generate({
      schema,
      model: MODELS.haiku, // asking for thinking on Haiku promotes the call to Sonnet
      thinking: true,
      messages: [{ role: "user", content: "think about it" }],
    });

    const body = bodies[0]!;
    expect(body.model).toBe("claude-sonnet-5-5");
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body.thinking.budget_tokens).toBeUndefined();
    expect(body).not.toHaveProperty("temperature");
    expect(body.output_config?.effort).toBe("medium");
    expect(body.tool_choice).toBeUndefined();
  });

  test("an explicit effort overrides the default", async () => {
    const { bodies, stub } = recorder('{"tags":[]}');
    const ai = createAiClient({ provider: "anthropic", apiKey: "k", fetch: stub });
    await ai.generate({ schema, model: MODELS.sonnet, effort: "high", messages: [{ role: "user", content: "x" }] });
    expect(bodies[0]!.output_config?.effort).toBe("high");
  });

  test("complete: defaults to the current Haiku at low effort with no temperature", async () => {
    const { bodies, stub } = recorder("hello");
    const ai = createAiClient({ provider: "anthropic", apiKey: "k", fetch: stub });
    const out = await ai.complete({ messages: [{ role: "user", content: "hi" }], temperature: 0.3 });
    expect(out.content).toBe("hello");
    const body = bodies[0]!;
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body).not.toHaveProperty("temperature");
    expect(body.output_config?.effort).toBe("low");
  });
});

describe("raw Anthropic client requests", () => {
  test("never sends temperature, defaults to the current Haiku, and sends effort only when asked", async () => {
    const { bodies, stub } = recorder("ok");
    const client = createAnthropicClient({ apiKey: "k", fetch: stub });

    await client.complete({ messages: [{ role: "user", content: "hi" }], temperature: 0 } as never);
    await client.complete({ messages: [{ role: "user", content: "hi" }], effort: "low" });

    expect(bodies[0]!.model).toBe("claude-haiku-5-5");
    expect(bodies[0]).not.toHaveProperty("temperature");
    expect(bodies[0]).not.toHaveProperty("output_config"); // older models reject effort: opt-in only
    expect(bodies[1]!.output_config).toEqual({ effort: "low" });
  });

  test("reads the text block even when the reply starts with a thinking block", async () => {
    const stub = (async () =>
      new Response(
        JSON.stringify({
          id: "m",
          type: "message",
          role: "assistant",
          model: "claude-haiku-5-5",
          content: [
            { type: "thinking", thinking: "", signature: "sig" },
            { type: "text", text: '{"verdict":"A"}' },
          ],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
    const client = createAnthropicClient({ apiKey: "k", fetch: stub });
    const out = await client.complete({ messages: [{ role: "user", content: "x" }] });
    expect(out.content).toBe('{"verdict":"A"}');
  });

  test("warns when the reply was truncated or refused instead of failing silently", async () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...a: unknown[]) => void warnings.push(a.join(" "));
    try {
      const { stub } = recorder("", { stop_reason: "max_tokens", content: [] });
      const client = createAnthropicClient({ apiKey: "k", fetch: stub });
      const out = await client.complete({ messages: [{ role: "user", content: "x" }], feature: "test-feature" });
      expect(out.content).toBe("");
      expect(warnings.join("\n")).toContain("test-feature");
      expect(warnings.join("\n")).toContain("max_tokens");
    } finally {
      console.warn = original;
    }
  });
});
