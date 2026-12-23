import { describe, expect, it } from "vitest";
import { EmoticonUsage } from "@/core/types";
import {
  fileToBytes,
  normalizeShortcodeInput,
  PACK_USAGE_OPTIONS,
  shortcodeFromFilename,
  uniqueShortcode,
  usageLabel,
  validateShortcode,
} from "./emoticons";

describe("shared emoticon helpers", () => {
  it("lists selectable pack usage values", () => {
    expect(PACK_USAGE_OPTIONS).toEqual([
      EmoticonUsage.Emoji,
      EmoticonUsage.Sticker,
      EmoticonUsage.All,
    ]);
  });

  it("labels emoticon usage values", () => {
    expect(usageLabel(EmoticonUsage.Emoji)).toBe("Emoji");
    expect(usageLabel(EmoticonUsage.Sticker)).toBe("Sticker");
    expect(usageLabel(EmoticonUsage.All)).toBe("Emoji & Sticker");
    expect(usageLabel(EmoticonUsage.Inherit)).toBe("Follow Pack");
  });

  it("converts selected files to byte payloads", async () => {
    await expect(fileToBytes(null)).resolves.toBeNull();

    const file = new File([new Uint8Array([1, 2, 3])], "emoji.webp", {
      type: "image/webp",
    });

    await expect(fileToBytes(file)).resolves.toEqual({
      bytes: [1, 2, 3],
      mimeType: "image/webp",
    });
  });

  it("normalizes, derives, deduplicates, and validates shortcodes", () => {
    expect(normalizeShortcodeInput("  :party_cat:  ")).toBe("party_cat");
    expect(shortcodeFromFilename("Party Parrot (Final)!.GIF")).toBe("party_parrot_final");
    expect(shortcodeFromFilename("...png")).toBe("emoji");

    const existing = new Set(["cat", "cat_2"]);
    expect(uniqueShortcode("cat", existing)).toBe("cat_3");
    expect(uniqueShortcode("dog", existing)).toBe("dog");

    expect(validateShortcode("   ")).toBe("empty");
    expect(validateShortcode("bad space")).toBe("invalid");
    expect(validateShortcode(":cat:", existing)).toBe("duplicate");
    expect(validateShortcode(":cat:", existing, "cat")).toBeNull();
    expect(validateShortcode("happy_cat-1+")).toBeNull();
  });
});
