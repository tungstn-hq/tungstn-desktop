// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ChoiceCardButton } from "./choice-card-button";

describe("ChoiceCardButton", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("exposes selection semantics and shared interaction states", async () => {
    await act(async () => {
      root.render(<ChoiceCardButton selected>Dark theme</ChoiceCardButton>);
    });

    const button = container.querySelector("button")!;
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.dataset.selected).toBe("true");
    expect(button.className).toContain("border-primary");
    expect(button.className).toContain("focus-visible:ring-1");
  });

  it("supports top-aligned descriptive content", async () => {
    await act(async () => {
      root.render(
        <ChoiceCardButton selected={false} contentAlignment="start">
          <span>All messages</span>
        </ChoiceCardButton>,
      );
    });

    expect(container.querySelector("button")?.className).toContain("items-start");
  });
});
