// Helpers for putting arbitrary text into LLM request bodies.
//
// Slicing a JS string by UTF-16 code unit can cut an emoji's surrogate pair in
// half, leaving a lone surrogate. That serializes into a request body that the
// Anthropic API rejects with HTTP 400 ("not valid JSON: unexpected end of hex
// escape"). Always clip by code point and strip lone surrogates.

/** Replace any lone surrogates with U+FFFD so the string is well-formed. */
export function wellFormed(text: string): string {
  return text.toWellFormed();
}

/** Clip to at most `max` code points (never splits a surrogate pair). */
export function clip(text: string, max: number): string {
  const safe = wellFormed(text);
  const chars = Array.from(safe);
  return chars.length <= max ? safe : chars.slice(0, max).join("");
}
