import { generateText, generateObject, streamText, stepCountIs } from "ai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { z } from "zod";
import { recordAiUsage, errorText } from "./ai-usage";
import { MODELS } from "./models";
import type { Effort } from "./models";

type Provider = "anthropic" | "openai" | "ollama";

interface AiConfig {
  provider: Provider;
  apiKey?: string;
  model?: string;
  baseURL?: string; // for ollama
  /** Fetch override, so tests can observe the request body without a network. */
  fetch?: typeof fetch;
}

interface Message {
  role: "user" | "assistant" | "system";
  content: string;
}

interface CompleteOptions {
  messages: Message[];
  system?: string;
  maxTokens?: number;
  /** Ignored for Anthropic: the 5.x models reject temperature. Still honoured for OpenAI and Ollama. */
  temperature?: number;
  model?: string;
  /** Anthropic only: how much the model thinks. Defaults to "low" for complete/generate. */
  effort?: Effort;
  /** Which Maisie feature is making the call — recorded in ai_usage. */
  feature?: string;
}

interface CompleteResult {
  content: string;
  inputTokens: number;
  outputTokens: number;
}

interface GenerateOptions<T> extends CompleteOptions {
  schema: z.ZodSchema<T>;
  schemaName?: string;
  /** Anthropic only: adaptive thinking on a Sonnet-class model (a Haiku model is promoted to Sonnet). Effort defaults to "medium". */
  thinking?: boolean;
}

export function createAiClient(config: AiConfig) {
  const DEFAULT_MODELS: Record<Provider, string> = {
    anthropic: MODELS.haiku,
    openai: "gpt-4o-mini",
    ollama: "llama3",
  };

  function resolveModelId(modelOverride?: string): string {
    return modelOverride ?? config.model ?? DEFAULT_MODELS[config.provider];
  }

  function getModel(modelOverride?: string) {
    const modelId = resolveModelId(modelOverride);

    if (config.provider === "anthropic") {
      const anthropic = createAnthropic({ apiKey: config.apiKey, ...(config.fetch ? { fetch: config.fetch } : {}) });
      return anthropic(modelId);
    }

    if (config.provider === "openai") {
      const openai = createOpenAI({ apiKey: config.apiKey });
      return openai(modelId);
    }

    // ollama — use openai-compatible endpoint
    const ollama = createOpenAI({
      baseURL: config.baseURL ?? "http://localhost:11434/v1",
      apiKey: "ollama",
    });
    return ollama(modelId);
  }

  // Record one LLM call in ai_usage (success or failure). Never throws.
  function track(
    feature: string | undefined,
    model: string,
    startedAt: number,
    outcome: { usage?: { inputTokens?: number; outputTokens?: number }; error?: unknown },
  ) {
    recordAiUsage({
      feature: feature ?? "unspecified",
      provider: config.provider,
      model,
      inputTokens: outcome.usage?.inputTokens ?? 0,
      outputTokens: outcome.usage?.outputTokens ?? 0,
      status: outcome.error === undefined ? "ok" : "error",
      errorMessage: outcome.error === undefined ? undefined : errorText(outcome.error),
      durationMs: Date.now() - startedAt,
    });
  }

  const isAnthropic = config.provider === "anthropic";

  /** Anthropic-only request options; empty for other providers so they see exactly what they saw before. */
  function anthropicOptions(extra: { effort?: Effort; structured?: boolean; adaptiveThinking?: boolean }) {
    if (!isAnthropic) return {};
    return {
      providerOptions: {
        anthropic: {
          ...(extra.effort ? { effort: extra.effort } : {}),
          // The provider only knows model IDs up to 4.6 and would otherwise fall back to a forced JSON tool call, which
          // the 5.x models reject. outputFormat uses output_config.format.
          ...(extra.structured ? { structuredOutputMode: "outputFormat" } : {}),
          ...(extra.adaptiveThinking ? { thinking: { type: "adaptive" } } : {}),
        },
      },
    };
  }

  async function complete(options: CompleteOptions): Promise<CompleteResult> {
    const messages = options.messages.filter((m) => m.role !== "system");
    const system =
      options.system ?? options.messages.find((m) => m.role === "system")?.content;

    const model = resolveModelId(options.model);
    const startedAt = Date.now();
    let result;
    try {
      result = await generateText({
        model: getModel(options.model),
        messages: messages as any,
        system,
        maxOutputTokens: options.maxTokens ?? 1024,
        ...(isAnthropic ? {} : { temperature: options.temperature }),
        ...anthropicOptions({ effort: options.effort ?? "low" }),
      });
    } catch (err) {
      track(options.feature, model, startedAt, { error: err });
      throw err;
    }
    track(options.feature, model, startedAt, { usage: result.usage });

    return {
      content: result.text,
      inputTokens: result.usage.inputTokens ?? 0,
      outputTokens: result.usage.outputTokens ?? 0,
    };
  }

  async function generate<T>(options: GenerateOptions<T>): Promise<T> {
    const messages = options.messages.filter((m) => m.role !== "system");
    const system =
      options.system ?? options.messages.find((m) => m.role === "system")?.content;

    const modelId = options.model ?? config.model;
    const startedAt = Date.now();

    // Extended thinking: Anthropic only. Adaptive thinking on a Sonnet-class model; how hard it thinks is the effort level
    // (there is no thinking budget and no temperature on the 5.x models).
    if (options.thinking && isAnthropic) {
      const thinkingModelId = !modelId || modelId.includes("haiku") ? MODELS.sonnet : modelId;
      const thinkingModel = getModel(thinkingModelId);
      let result: any;
      try {
        result = await (generateObject as any)({
          model: thinkingModel,
          messages,
          system,
          schema: options.schema,
          schemaName: options.schemaName,
          maxOutputTokens: options.maxTokens ?? 2048,
          ...anthropicOptions({ effort: options.effort ?? "medium", structured: true, adaptiveThinking: true }),
        });
      } catch (err) {
        track(options.feature, resolveModelId(thinkingModelId), startedAt, { error: err });
        throw err;
      }
      track(options.feature, resolveModelId(thinkingModelId), startedAt, { usage: result.usage });
      return result.object;
    }

    let result: any;
    try {
      result = await (generateObject as any)({
        model: getModel(modelId),
        messages,
        system,
        schema: options.schema,
        schemaName: options.schemaName,
        maxOutputTokens: options.maxTokens ?? 2048,
        ...(!isAnthropic && options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...anthropicOptions({ effort: options.effort ?? "low", structured: true }),
      });
    } catch (err) {
      track(options.feature, resolveModelId(modelId), startedAt, { error: err });
      throw err;
    }
    track(options.feature, resolveModelId(modelId), startedAt, { usage: result.usage });

    return result.object;
  }

  async function* stream(
    options: CompleteOptions & {
      tools?: Record<string, unknown>;
      maxSteps?: number;
    }
  ): AsyncGenerator<string> {
    const messages = options.messages.filter((m) => m.role !== "system");
    const system =
      options.system ?? options.messages.find((m) => m.role === "system")?.content;

    const model = resolveModelId(options.model);
    const startedAt = Date.now();
    const result = streamText({
      model: getModel(options.model),
      messages: messages as any,
      system,
      maxOutputTokens: options.maxTokens,
      ...(isAnthropic ? {} : { temperature: options.temperature }),
      ...anthropicOptions({ effort: options.effort }),
      tools: options.tools as any,
      ...(options.maxSteps !== undefined
        ? { stopWhen: stepCountIs(options.maxSteps) }
        : {}),
    });

    try {
      for await (const chunk of result.textStream) {
        yield chunk;
      }
    } catch (err) {
      track(options.feature, model, startedAt, { error: err });
      throw err;
    }
    track(options.feature, model, startedAt, { usage: await result.totalUsage });
  }

  return { complete, generate, stream, getModel };
}

export type AiClient = ReturnType<typeof createAiClient>;

export function createAiClientFromEnv(): AiClient | null {
  const provider = (process.env.AI_PROVIDER ?? "anthropic") as Provider;

  if (provider === "anthropic") {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return null;
    return createAiClient({ provider, apiKey, model: process.env.AI_MODEL });
  }

  if (provider === "openai") {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) return null;
    return createAiClient({ provider, apiKey, model: process.env.AI_MODEL });
  }

  if (provider === "ollama") {
    return createAiClient({
      provider,
      baseURL: process.env.OLLAMA_HOST ?? "http://localhost:11434/v1",
      model: process.env.AI_MODEL ?? "llama3",
    });
  }

  return null;
}
