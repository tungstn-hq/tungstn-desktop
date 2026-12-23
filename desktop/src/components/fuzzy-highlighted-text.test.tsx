import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FuzzyHighlightedText } from "./fuzzy-highlighted-text";

describe("FuzzyHighlightedText", () => {
  it("renders fuzzy character clusters as semantic marks without changing the text", () => {
    const markup = renderToStaticMarkup(createElement(FuzzyHighlightedText, {
      text: "Community Lounge",
      query: "lunge",
    }));

    expect(markup).toContain('data-slot="fuzzy-highlight"');
    expect(markup).toContain('class="rounded bg-primary text-primary-foreground"');
    expect(markup).toContain(">L</mark>o<mark");
    expect(markup.replace(/<[^>]+>/g, "")).toBe("Community Lounge");
  });
});
