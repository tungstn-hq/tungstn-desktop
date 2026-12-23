// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWindowActive } from "./use-window-active";

describe("useWindowActive", () => {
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
    Reflect.deleteProperty(window, "electronAPI");
  });

  it("uses Electron's native window state instead of DOM focus", async () => {
    let publishNativeState: ((active: boolean) => void) | null = null;
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: {
        getWindowActive: vi.fn(async () => true),
        onWindowActiveChanged: vi.fn((callback: (active: boolean) => void) => {
          publishNativeState = callback;
          return vi.fn();
        }),
      },
    });

    function Harness() {
      return createElement("output", null, useWindowActive() ? "active" : "inactive");
    }

    await act(async () => {
      root.render(createElement(Harness));
      await Promise.resolve();
    });
    expect(container.textContent).toBe("active");

    await act(async () => window.dispatchEvent(new Event("blur")));
    expect(container.textContent).toBe("active");

    await act(async () => publishNativeState?.(false));
    expect(container.textContent).toBe("inactive");

    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(container.textContent).toBe("inactive");

    await act(async () => publishNativeState?.(true));
    expect(container.textContent).toBe("active");

    // Mounting a new subscriber (e.g. ParticipantVideo right as a WebContentsView picker closes)
    // while document.hasFocus() is still false must NOT clobber Electron's native active state.
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    try {
      function SecondHarness() {
        return createElement(
          "div",
          null,
          createElement("output", null, useWindowActive() ? "active" : "inactive"),
          createElement("span", null, useWindowActive() ? "active" : "inactive"),
        );
      }
      await act(async () => {
        root.render(createElement(SecondHarness));
      });
      expect(container.textContent).toBe("activeactive");
    } finally {
      hasFocusSpy.mockRestore();
    }
  });
});
