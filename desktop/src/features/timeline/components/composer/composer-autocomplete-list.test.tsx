// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AutocompleteOption } from "./hooks/use-composer-autocomplete";
import { ComposerAutocompleteList } from "./composer-autocomplete-list";

describe("ComposerAutocompleteList", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders custom emoji as images and native emoji as glyphs", async () => {
    const options: AutocompleteOption[] = [
      {
        kind: "emoji",
        label: "blobcat",
        slug: ":blobcat:",
        meta: "Room",
        icon: "https://emoji.test/blobcat.webp",
      },
      {
        kind: "emoji",
        label: "thumbsup",
        slug: "👍",
        meta: "Thumbs Up",
        icon: null,
        native: "👍",
      },
    ];
    const onApply = vi.fn();

    await act(async () => {
      root.render(createElement(ComposerAutocompleteList, {
        options,
        emoticonMap: new Map([
          ["blobcat", "https://emoji.test/blobcat.webp"],
          ["thumbsup", "https://emoji.test/not-used.webp"],
        ]),
        onApply,
      }));
    });

    expect(container.querySelector('img[alt="blobcat"]')?.getAttribute("src")).toBe("https://emoji.test/blobcat.webp");
    expect(container.querySelector('img[alt="thumbsup"]')).toBeNull();
    expect(container.textContent).toContain("👍");
    expect(container.textContent).toContain(":thumbsup:");
    expect(container.textContent).toContain("Thumbs Up");

    const nativeButton = Array.from(container.querySelectorAll("button"))
      .find((button) => button.textContent?.includes(":thumbsup:"));

    await act(async () => {
      nativeButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onApply).toHaveBeenCalledWith(options[1]);
  });

  it("displays localized slash command description alongside name and right-aligned usage syntax", async () => {
    const options: AutocompleteOption[] = [
      {
        kind: "command",
        label: "join",
        slug: "/join",
        description: "Join a room or space",
        meta: "/join #room:server",
        icon: null,
      },
    ];

    await act(async () => {
      root.render(createElement(ComposerAutocompleteList, {
        options,
        emoticonMap: new Map(),
        onApply: vi.fn(),
      }));
    });

    expect(container.textContent).toContain("join");
    expect(container.querySelector("[data-composer-autocomplete-description]")?.textContent)
      .toBe("Join a room or space");
    expect(container.textContent).toContain("/join #room:server");
  });
});
