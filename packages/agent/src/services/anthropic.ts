import { recordAiUsage, errorText } from "./ai-usage";
import { MODELS } from "./models";
import type { Effort } from "./models";

interface AnthropicConfig {
  apiKey: string;
  /** Fetch override, so tests can observe the request body without a network. */
  fetch?: typeof fetch;
}

interface Message {
  role: "user" | "assistant";
  content: string;
}

interface CompletionOptions {
  model?: string;
  messages: Message[];
  /** Thinking tokens count against this, so leave room for the reasoning as well as the answer. */
  maxTokens?: number;
  system?: string;
  /** How much the model thinks (output_config.effort). Omitted unless set: older models reject the field. */
  effort?: Effort;
  /** Which Maisie feature is making the call — recorded in ai_usage. */
  feature?: string;
}

interface CompletionResponse {
  content: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}

export function createAnthropicClient(config: AnthropicConfig) {
  async function complete(options: CompletionOptions): Promise<CompletionResponse> {
    const body: Record<string, unknown> = {
      model: options.model || MODELS.haiku,
      max_tokens: options.maxTokens || 1024,
      messages: options.messages,
    };
    // No temperature/top_p/top_k: the 5.x models reject them (and the newest API version rejects them everywhere).
    if (options.effort) body.output_config = { effort: options.effort };
    if (options.system) body.system = options.system;

    const feature = options.feature ?? "unspecified";
    const requestedModel = String(body.model);
    const startedAt = Date.now();
    const track = (
      status: "ok" | "error",
      extra: { model?: string; inputTokens?: number; outputTokens?: number; error?: unknown } = {},
    ) =>
      recordAiUsage({
        feature,
        provider: "anthropic",
        model: extra.model ?? requestedModel,
        inputTokens: extra.inputTokens ?? 0,
        outputTokens: extra.outputTokens ?? 0,
        status,
        errorMessage: extra.error === undefined ? undefined : errorText(extra.error),
        durationMs: Date.now() - startedAt,
      });

    let res: Response;
    try {
      res = await (config.fetch ?? fetch)("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": config.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(body),
      });
    } catch (err) {
      track("error", { error: err });
      throw err;
    }

    if (!res.ok) {
      const text = await res.text();
      const err = new Error(`Anthropic API ${res.status}: ${text}`);
      track("error", { error: err });
      throw err;
    }

    const json = await res.json() as any;
    track("ok", {
      model: json.model,
      inputTokens: json.usage?.input_tokens || 0,
      outputTokens: json.usage?.output_tokens || 0,
    });
    // The reply can begin with thinking blocks: take the text block by type, never by position.
    const textBlock = json.content?.find((b: any) => b.type === "text");
    if (json.stop_reason === "refusal" || json.stop_reason === "max_tokens") {
      console.warn(
        `[anthropic] ${feature}: stop_reason=${json.stop_reason}` +
          (json.stop_details?.category ? ` (${json.stop_details.category})` : "") +
          (json.stop_reason === "max_tokens" ? ": raise maxTokens, thinking tokens count against it" : ""),
      );
    }

    return {
      content: textBlock?.text || "",
      model: json.model,
      inputTokens: json.usage?.input_tokens || 0,
      outputTokens: json.usage?.output_tokens || 0,
    };
  }

  return { complete };
}

export type AnthropicClient = ReturnType<typeof createAnthropicClient>;

export function createAnthropicClientFromEnv() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) return null;
  return createAnthropicClient({ apiKey });
}
