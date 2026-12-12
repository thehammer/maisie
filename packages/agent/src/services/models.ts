/**
 * The Claude models Maisie calls. One place, so moving to a newer model is a one-line change. IDs are exact and carry no
 * date suffix.
 *
 * What the 5.x models changed that callers must respect (see docs/agent.md):
 *  - `temperature`, `top_p` and `top_k` are rejected, so Anthropic requests never send them.
 *  - Thinking is adaptive and on by default, and thinking tokens count against `max_tokens`: pick `effort` instead of a thinking
 *    budget, and give short outputs enough `max_tokens` to cover the reasoning as well as the answer.
 *  - Forced tool use (`tool_choice` any/tool) is rejected, so structured output goes through `output_config.format`.
 */
export const MODELS = {
  /** Chat, event reasoning and judgement-heavy classification. */
  sonnet: "claude-sonnet-5-5",
  /** Cheap, fast work: classification, routing, dedup verdicts. */
  haiku: "claude-haiku-5-5",
} as const;

/** How much the model thinks. `low` suits chat and classification, `medium` agentic work. */
export type Effort = "low" | "medium" | "high" | "max";
