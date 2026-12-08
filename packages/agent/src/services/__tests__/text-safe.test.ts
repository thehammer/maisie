import { describe, expect, test } from "bun:test";
import { clip, wellFormed } from "../text-safe";

describe("text-safe", () => {
  test("clip never splits an emoji surrogate pair", () => {
    const text = "a".repeat(99) + "📺" + "tail";
    const out = clip(text, 100);
    expect(out).toBe("a".repeat(99) + "📺");
    expect(out.isWellFormed()).toBe(true);
  });

  test("a naive slice at the same spot is the bug this guards against", () => {
    const text = "a".repeat(99) + "📺";
    expect(text.slice(0, 100).isWellFormed()).toBe(false);
  });

  test("wellFormed replaces lone surrogates so JSON round-trips as valid text", () => {
    const broken = "x\ud83dy";
    const fixed = wellFormed(broken);
    expect(fixed.isWellFormed()).toBe(true);
    expect(JSON.parse(JSON.stringify({ s: fixed })).s).toBe(fixed);
  });

  test("short strings pass through unchanged", () => {
    expect(clip("hello", 100)).toBe("hello");
  });
});
