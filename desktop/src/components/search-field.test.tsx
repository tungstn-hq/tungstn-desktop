// @vitest-environment happy-dom

import { createElement, useState } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SearchField } from "./search-field";

describe("SearchField", () => {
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

  it("is a controlled, context-free search field that can be typed and cleared", async () => {
    function Harness() {
      const [value, setValue] = useState("");
      return createElement(SearchField, {
        value,
        onValueChange: setValue,
        label: "Filter this list",
        clearLabel: "Clear filter",
      });
    }

    await act(async () => root.render(createElement(Harness)));

    const input = container.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
    expect(input.getAttribute("aria-label")).toBe("Filter this list");
    expect(input.type).toBe("text");
    expect(input.inputMode).toBe("search");

    await setInputValue(input, "alice");
    expect(input.value).toBe("alice");

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Clear filter"]')!.click();
    });
    expect(input.value).toBe("");
  });

  it("clears a populated field with Escape without handling an empty field", async () => {
    const onValueChange = vi.fn();
    await act(async () => {
      root.render(createElement(SearchField, {
        value: "alice",
        onValueChange,
        label: "Filter this list",
        clearLabel: "Clear filter",
      }));
    });

    const input = container.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(onValueChange).toHaveBeenCalledWith("");

    onValueChange.mockClear();
    await act(async () => {
      root.render(createElement(SearchField, {
        value: "",
        onValueChange,
        label: "Filter this list",
        clearLabel: "Clear filter",
      }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("can expose a context-specific clear action independently of its value", async () => {
    const onValueChange = vi.fn();
    const onClear = vi.fn();
    await act(async () => {
      root.render(createElement(SearchField, {
        value: "",
        onValueChange,
        onClear,
        showClear: true,
        label: "Search messages",
        clearLabel: "Close search",
      }));
    });

    const clearButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Close search"]',
    )!;
    expect(clearButton.className).toContain("hover:bg-accent");

    await act(async () => {
      clearButton.click();
    });

    expect(onClear).toHaveBeenCalledOnce();
    expect(onValueChange).not.toHaveBeenCalled();
  });
});

async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;

  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
