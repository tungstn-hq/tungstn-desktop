// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MessageSearch } from "./message-search";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key,
  }),
}));

describe("MessageSearch", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("uses the shared field while preserving timeline submission and close actions", async () => {
    const onQueryChange = vi.fn();
    const onSubmit = vi.fn();
    const onClose = vi.fn();

    await act(async () => {
      root.render(createElement(MessageSearch, {
        active: true,
        query: "",
        onQueryChange,
        onSubmit,
        onClose,
      }));
    });

    expect(container.querySelector('[data-slot="search-field"]')).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Close search"]')!.click();
    });
    expect(onClose).toHaveBeenCalledOnce();

    await act(async () => {
      container.querySelector("form")!.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
    expect(onSubmit).toHaveBeenCalledOnce();
  });
});
