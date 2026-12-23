// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsOverlayFrame } from "./settings-overlay-frame";

describe("SettingsOverlayFrame", () => {
  let container: HTMLDivElement;
  let opener: HTMLButtonElement;
  let root: Root | null;

  beforeEach(() => {
    opener = document.createElement("button");
    opener.textContent = "Open settings";
    document.body.appendChild(opener);
    opener.focus();

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    container.remove();
    opener.remove();
  });

  it("provides the shared modal scope and transition frame", async () => {
    await act(async () => {
      root?.render(
        createElement(
          SettingsOverlayFrame,
          {
            children: createElement("div", null, "Settings content"),
            closing: false,
            label: "Room Settings",
          },
        ),
      );
    });

    const frame = container.querySelector<HTMLElement>("[data-settings-overlay]");
    expect(frame?.getAttribute("role")).toBe("dialog");
    expect(frame?.getAttribute("aria-modal")).toBe("true");
    expect(frame?.getAttribute("aria-label")).toBe("Room Settings");
    expect(frame?.dataset.shortcutScope).toBe("modal");
    expect(frame?.classList.contains("settings-enter")).toBe(true);
    expect(frame?.classList.contains("overflow-hidden")).toBe(true);
    expect(frame?.classList.contains("inset-x-2")).toBe(true);
    expect(frame?.classList.contains("bottom-2")).toBe(true);
    expect(frame?.classList.contains("rounded-sm")).toBe(true);

    await act(async () => {
      root?.render(
        createElement(
          SettingsOverlayFrame,
          {
            children: createElement("div", null, "Settings content"),
            closing: true,
            label: "Room Settings",
          },
        ),
      );
    });

    expect(frame?.classList.contains("settings-exit")).toBe(true);
  });

  it("restores focus to the element that opened the settings overlay", async () => {
    await act(async () => {
      root?.render(
        createElement(
          SettingsOverlayFrame,
          {
            children: createElement("button", null, "Inside settings"),
            closing: false,
            label: "Settings",
          },
        ),
      );
    });

    container.querySelector<HTMLButtonElement>("button")?.focus();
    expect(document.activeElement).not.toBe(opener);

    await act(async () => {
      root?.unmount();
    });
    root = null;

    expect(document.activeElement).toBe(opener);
  });
});
