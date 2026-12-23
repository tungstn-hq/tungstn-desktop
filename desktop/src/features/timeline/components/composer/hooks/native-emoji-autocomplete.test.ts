import { describe, expect, it } from "vitest";
import type { ComposerAutocompleteState } from "../composer-autocomplete-model";
import { EmojiMartNativeEmojiAutocompleteSource } from "./native-emoji-autocomplete";

function emojiState(query: string): ComposerAutocompleteState {
  return {
    kind: "emoji",
    query,
    start: 0,
    end: query.length + 1,
  };
}

function firstNativeIndex(
  options: Awaited<ReturnType<EmojiMartNativeEmojiAutocompleteSource["search"]>>,
  natives: string[],
): number {
  return options.findIndex((item) => {
    const native = item.option.native ?? item.option.slug;
    return natives.includes(native);
  });
}

describe("EmojiMartNativeEmojiAutocompleteSource", () => {
  it("resolves :) to a smiling option before disappointed or frowning candidates", async () => {
    const source = new EmojiMartNativeEmojiAutocompleteSource();
    const options = await source.search(emojiState(")"));
    const smilingIndex = firstNativeIndex(options, ["🙂", "😄", "😀"]);
    const frowningIndex = firstNativeIndex(options, ["😞", "☹️", "🙁"]);

    expect(smilingIndex).toBe(0);
    if (frowningIndex >= 0) expect(smilingIndex).toBeLessThan(frowningIndex);
    expect(options[0]?.option).toMatchObject({
      kind: "emoji",
      slug: "🙂",
      native: "🙂",
      meta: "Slightly Smiling Face",
    });
  });

  it("resolves :( to a disappointed or frowning option before smiling candidates", async () => {
    const source = new EmojiMartNativeEmojiAutocompleteSource();
    const options = await source.search(emojiState("("));
    const frowningIndex = firstNativeIndex(options, ["😞", "☹️", "🙁"]);
    const smilingIndex = firstNativeIndex(options, ["🙂", "😄", "😀"]);

    expect(frowningIndex).toBe(0);
    if (smilingIndex >= 0) expect(frowningIndex).toBeLessThan(smilingIndex);
    expect(options[0]?.option).toMatchObject({
      kind: "emoji",
      slug: "😞",
      native: "😞",
      meta: "Disappointed Face",
    });
  });

  it("resolves smile with shortcode and colon-prefixed queries", async () => {
    const source = new EmojiMartNativeEmojiAutocompleteSource();
    const smileOptions = await source.search(emojiState("smile"));
    const colonSmileOptions = await source.search(emojiState(":smile"));
    const expectedSmile = expect.objectContaining({
      option: expect.objectContaining({
        kind: "emoji",
        label: "smile",
        slug: "😄",
        native: "😄",
      }),
    });

    expect(smileOptions).toContainEqual(expectedSmile);
    expect(colonSmileOptions).toContainEqual(expectedSmile);
  });

  it("looks up frequent native emoji by glyph", () => {
    const source = new EmojiMartNativeEmojiAutocompleteSource();

    expect(source.optionByNative("👍")).toMatchObject({
      kind: "emoji",
      label: "+1",
      slug: "👍",
      native: "👍",
      meta: "Thumbs Up",
    });
  });
});
