// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsNavItem } from "./settings-nav-item";

describe("SettingsNavItem", () => {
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

  it("exposes selected navigation semantics", async () => {
    await act(async () => {
      root.render(<SettingsNavItem selected>General</SettingsNavItem>);
    });

    const button = container.querySelector("button")!;
    expect(button.getAttribute("aria-current")).toBe("page");
    expect(button.dataset.selected).toBe("true");
  });

  it("shares the category presentation without duplicating button states", async () => {
    await act(async () => {
      root.render(<SettingsNavItem kind="category">Account</SettingsNavItem>);
    });

    const button = container.querySelector("button")!;
    expect(button.className).toContain("uppercase");
    expect(button.className).toContain("focus-visible:ring-1");
  });
});
