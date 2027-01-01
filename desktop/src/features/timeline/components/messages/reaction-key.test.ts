import { describe, expect, it } from "vitest";
import { sanitizeReactionShortcode } from "./reaction-key";

describe("sanitizeReactionShortcode", () => {
  it("normalizes valid bare and colon-wrapped shortcodes to :name:", () => {
    expect(sanitizeReactionShortcode("ok")).toBe(":ok:");
    expect(sanitizeReactionShortcode(":ok:")).toBe(":ok:");
    expect(sanitizeReactionShortcode("  blob_cat-1+2  ")).toBe(":blob_cat-1+2:");
    expect(sanitizeReactionShortcode(`:${"a".repeat(64)}:`)).toBe(`:${"a".repeat(64)}:`);
  });

  it("rejects unpaired colons and invalid shortcodes", () => {
    expect(sanitizeReactionShortcode(":missing_end")).toBeNull();
    expect(sanitizeReactionShortcode("missing_start:")).toBeNull();
    expect(sanitizeReactionShortcode("::double::")).toBeNull();
    expect(sanitizeReactionShortcode(":")).toBeNull();
    expect(sanitizeReactionShortcode("::")).toBeNull();
    expect(sanitizeReactionShortcode("")).toBeNull();
    expect(sanitizeReactionShortcode("   ")).toBeNull();
    expect(sanitizeReactionShortcode(null)).toBeNull();
    expect(sanitizeReactionShortcode(undefined)).toBeNull();
    expect(sanitizeReactionShortcode("mxc://example.org/leak")).toBeNull();
    expect(sanitizeReactionShortcode("<script>alert(1)</script>")).toBeNull();
    expect(sanitizeReactionShortcode("has space")).toBeNull();
    expect(sanitizeReactionShortcode("a".repeat(65))).toBeNull();
    expect(sanitizeReactionShortcode("\ufeffok\ufeff")).toBeNull();
    expect(sanitizeReactionShortcode("\u0085ok\u0085")).toBeNull();
  });
});
