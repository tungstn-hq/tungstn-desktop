// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { ScoredAutocompleteOption } from "../composer-autocomplete-model";
import type { NativeEmojiAutocompleteSource } from "./native-emoji-autocomplete";
import { useComposerAutocomplete } from "./use-composer-autocomplete";

type ComposerAutocompleteResult = ReturnType<typeof useComposerAutocomplete>;

function nativeEmojiOption(label: string, native: string, meta: string): ScoredAutocompleteOption {
  return {
    option: {
      kind: "emoji",
      label,
      slug: native,
      meta,
      icon: null,
      native,
    },
    score: 0,
    source: "native",
    order: 0,
  };
}

function ComposerAutocompleteProbe({
  nativeEmojiSource,
  onResult,
}: {
  nativeEmojiSource: NativeEmojiAutocompleteSource;
  onResult: (result: ComposerAutocompleteResult) => void;
}) {
  const result = useComposerAutocomplete({
    text: ":spark",
    cursorPosition: ":spark".length,
    emojiPickerOpen: false,
    customEmojiEntries: [],
    members: [],
    nativeEmojiSource,
  });

  onResult(result);
  return null;
}

describe("useComposerAutocomplete", () => {
  it("uses an injected native source for async emoji search", async () => {
    const search = vi.fn(async () => [nativeEmojiOption("sparkles", "✨", "Sparkles")]);
    const nativeEmojiSource: NativeEmojiAutocompleteSource = {
      defaultOptions: () => [],
      optionByNative: () => null,
      search,
    };
    let latestResult: ComposerAutocompleteResult | null = null;
    const host = document.createElement("div");
    const root = createRoot(host);

    document.body.appendChild(host);
    try {
      await act(async () => {
        root.render(createElement(ComposerAutocompleteProbe, {
          nativeEmojiSource,
          onResult: (result) => {
            latestResult = result;
          },
        }));
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(search).toHaveBeenCalledWith(expect.objectContaining({
        kind: "emoji",
        query: "spark",
      }));
      const result = latestResult as ComposerAutocompleteResult | null;
      expect(result).not.toBeNull();
      expect(result?.autocompleteOptions[0]).toMatchObject({
        kind: "emoji",
        label: "sparkles",
        slug: "✨",
        native: "✨",
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
