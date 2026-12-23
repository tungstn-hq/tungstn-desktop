// @vitest-environment happy-dom
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { RichTextPreview } from "./rich-text-preview";

function preview(body: string) {
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(<RichTextPreview body={body} />);
  return container;
}

describe("rich text preview", () => {
  it("renders formatting and link labels without exposing Markdown syntax or nested links", () => {
    const container = preview("**Bold**, *italic*, ~~removed~~, `code` and [the docs](https://example.org/docs)");

    expect(container.querySelector("strong")?.textContent).toBe("Bold");
    expect(container.querySelector("em")?.textContent).toBe("italic");
    expect(container.querySelector("del")?.textContent).toBe("removed");
    expect(container.querySelector("code")?.textContent).toBe("code");
    expect(container.textContent).toBe("Bold, italic, removed, code and the docs");
    expect(container.querySelector("a")).toBeNull();
  });

  it("keeps paragraphs, quotes, lists and code readable as an inline excerpt", () => {
    const container = preview("# Heading\n\nFirst\nsecond\n\n> Quote\n\n- One\n- Two\n\n```js\nconst value = 1;\n```\n\nLast");

    expect(container.textContent?.replace(/\s+/g, " ").trim()).toBe("Heading First second Quote One Two const value = 1; Last");
    expect(container.querySelector("h1, p, br, blockquote, ul, li, pre")).toBeNull();
    expect(container.querySelector("code")?.textContent).toBe("const value = 1;");
  });

  it("keeps mentions and spoilers out of the tab order of the containing row", () => {
    const container = preview("[Alice](https://matrix.to/#/@alice:example.org) ||secret||");

    expect(container.querySelector(".mention-badge")?.textContent).toBe("Alice");
    expect(container.querySelector(".mx-spoiler")?.textContent).toBe("secret");
    expect(container.querySelector("button, a, [tabindex], [role=button]")).toBeNull();
  });

  it("treats literal HTML and unsafe links as inert preview content", () => {
    const container = preview('<img src=x onerror="alert(1)"> **safe** [bad](javascript:alert(1))');

    expect(container.querySelector("strong")?.textContent).toBe("safe");
    expect(container.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(container.querySelector("img, script, iframe, a, [onerror], [onclick]")).toBeNull();
  });
});
