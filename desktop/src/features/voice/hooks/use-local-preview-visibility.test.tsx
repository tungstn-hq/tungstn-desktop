// @vitest-environment happy-dom

import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PAUSE_GRACE_MS,
  useLocalPreviewVisibility,
  type LocalPreviewVisibilityState,
  type UseLocalPreviewVisibilityOptions,
} from "./use-local-preview-visibility";

function setDocumentVisibilityState(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
}

describe("useLocalPreviewVisibility", () => {
  let container: HTMLDivElement;
  let root: Root;
  let publishWindowVisible: ((visible: boolean) => void) | null = null;
  let publishWindowActive: ((active: boolean) => void) | null = null;
  let intersectionCallback: IntersectionObserverCallback | null = null;
  const originalIntersectionObserver = globalThis.IntersectionObserver;

  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    setDocumentVisibilityState("visible");
    publishWindowVisible = null;
    intersectionCallback = null;
    publishWindowActive?.(true);

    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: {
        getWindowVisible: vi.fn(async () => true),
        onWindowVisibleChanged: vi.fn((callback: (visible: boolean) => void) => {
          publishWindowVisible = callback;
          return vi.fn();
        }),
        getWindowActive: vi.fn(async () => true),
        onWindowActiveChanged: vi.fn((callback: (active: boolean) => void) => {
          publishWindowActive = callback;
          return vi.fn();
        }),
      },
    });

    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = "0px";
      readonly thresholds = [0];
      constructor(callback: IntersectionObserverCallback) {
        intersectionCallback = callback;
      }
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
      takeRecords = vi.fn(() => []);
    }
    vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    Reflect.deleteProperty(window, "electronAPI");
    setDocumentVisibilityState("visible");
    if (originalIntersectionObserver) {
      vi.stubGlobal("IntersectionObserver", originalIntersectionObserver);
    } else {
      vi.unstubAllGlobals();
    }
    vi.useRealTimers();
  });

  function renderHarness(
    initialOptions: Omit<UseLocalPreviewVisibilityOptions, "targetRef"> = {},
  ) {
    let latest: LocalPreviewVisibilityState | null = null;

    function Harness(props: Omit<UseLocalPreviewVisibilityOptions, "targetRef">) {
      const ref = useRef<HTMLDivElement | null>(null);
      latest = useLocalPreviewVisibility({ ...props, targetRef: ref });
      return createElement("div", { ref }, latest.paused ? `paused:${latest.reason}` : "live");
    }

    const render = async (
      nextOptions: Omit<UseLocalPreviewVisibilityOptions, "targetRef"> = initialOptions,
    ) => {
      await act(async () => {
        root.render(createElement(Harness, nextOptions));
        await Promise.resolve();
      });
    };

    return {
      render,
      get latest(): LocalPreviewVisibilityState {
        return latest!;
      },
    };
  }

  it("pauses immediately (0 ms) on window hidden/minimized and on manual pause, and resumes immediately", async () => {
    const harness = renderHarness();
    await harness.render({ pauseWhenUnfocused: false });
    expect(harness.latest.paused).toBe(false);
    expect(harness.latest.reason).toBeNull();

    await act(async () => publishWindowVisible?.(false));
    expect(harness.latest.paused).toBe(true);
    expect(harness.latest.reason).toBe("window-hidden");
    expect(harness.latest.showSuspendedPlaceholder).toBe(false);

    await act(async () => publishWindowVisible?.(true));
    expect(harness.latest.paused).toBe(false);
    expect(harness.latest.reason).toBeNull();

    await harness.render({ manuallyPaused: true, pauseWhenUnfocused: false });
    expect(harness.latest.paused).toBe(true);
    expect(harness.latest.reason).toBe("manual");
    expect(harness.latest.showSuspendedPlaceholder).toBe(true);

    await harness.render({ manuallyPaused: false, pauseWhenUnfocused: false });
    expect(harness.latest.paused).toBe(false);
    expect(harness.latest.reason).toBeNull();
  });

  it("debounces document occlusion by 750 ms and cancels timer on brief flaps", async () => {
    const harness = renderHarness();
    await harness.render();
    expect(harness.latest.paused).toBe(false);

    await act(async () => {
      setDocumentVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(harness.latest.paused).toBe(false);

    // Flap shorter than 750 ms must not trigger pause.
    await act(async () => {
      vi.advanceTimersByTime(PAUSE_GRACE_MS - 1);
    });
    expect(harness.latest.paused).toBe(false);

    await act(async () => {
      setDocumentVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      vi.advanceTimersByTime(PAUSE_GRACE_MS * 2);
    });
    expect(harness.latest.paused).toBe(false);

    // Sustained occlusion >= 750 ms pauses with document-hidden and keeps canvas mounted.
    await act(async () => {
      setDocumentVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      vi.advanceTimersByTime(PAUSE_GRACE_MS);
    });
    expect(harness.latest.paused).toBe(true);
    expect(harness.latest.reason).toBe("document-hidden");
    expect(harness.latest.showSuspendedPlaceholder).toBe(false);

    // Immediate 0 ms resume when visible again.
    await act(async () => {
      setDocumentVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(harness.latest.paused).toBe(false);
  });

  it("debounces Settings overlay by 750 ms and resumes immediately when Settings begins closing", async () => {
    const harness = renderHarness();
    await harness.render({ workspaceHiddenBehindSettings: false });

    await harness.render({ workspaceHiddenBehindSettings: true });
    expect(harness.latest.paused).toBe(false);

    await act(async () => {
      vi.advanceTimersByTime(PAUSE_GRACE_MS);
    });
    expect(harness.latest.paused).toBe(true);
    expect(harness.latest.reason).toBe("settings-overlay");
    expect(harness.latest.showSuspendedPlaceholder).toBe(true);

    await harness.render({ workspaceHiddenBehindSettings: false });
    expect(harness.latest.paused).toBe(false);
  });

  it("debounces offscreen IntersectionObserver events and stays optimistic on 0x0 rootBounds", async () => {
    const harness = renderHarness();
    await harness.render();
    expect(intersectionCallback).not.toBeNull();

    // 0x0 rootBounds (as in happy-dom) must remain optimistically visible.
    await act(async () => {
      intersectionCallback!(
        [
          {
            isIntersecting: false,
            rootBounds: { width: 0, height: 0 } as DOMRectReadOnly,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver,
      );
    });
    await act(async () => {
      vi.advanceTimersByTime(PAUSE_GRACE_MS * 2);
    });
    expect(harness.latest.paused).toBe(false);
    expect(harness.latest.elementVisible).toBe(true);

    // Real viewport rootBounds with isIntersecting=false debounces 750 ms.
    await act(async () => {
      intersectionCallback!(
        [
          {
            isIntersecting: false,
            rootBounds: { width: 1280, height: 800 } as DOMRectReadOnly,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver,
      );
    });
    expect(harness.latest.paused).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(PAUSE_GRACE_MS);
    });
    expect(harness.latest.paused).toBe(true);
    expect(harness.latest.reason).toBe("offscreen");
    expect(harness.latest.showSuspendedPlaceholder).toBe(false);

    // Immediate resume on intersecting again.
    await act(async () => {
      intersectionCallback!(
        [
          {
            isIntersecting: true,
            rootBounds: { width: 1280, height: 800 } as DOMRectReadOnly,
          } as IntersectionObserverEntry,
        ],
        {} as IntersectionObserver,
      );
    });
    expect(harness.latest.paused).toBe(false);
  });

  it("keeps unfocused visible windows live when pauseWhenUnfocused is false, and debounces when true", async () => {
    const harness = renderHarness();
    await harness.render({ pauseWhenUnfocused: false });

    // Window loses focus (e.g., gaming on Monitor 2 while Tungstn is visible on Monitor 1).
    await act(async () => {
      publishWindowActive?.(false);
    });
    await act(async () => {
      vi.advanceTimersByTime(PAUSE_GRACE_MS * 5);
    });
    expect(harness.latest.paused).toBe(false);

    // Enabling pauseWhenUnfocused debounces 750 ms and then shows suspended placeholder.
    await harness.render({ pauseWhenUnfocused: true });
    expect(harness.latest.paused).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(PAUSE_GRACE_MS);
    });
    expect(harness.latest.paused).toBe(true);
    expect(harness.latest.reason).toBe("unfocused");
    expect(harness.latest.showSuspendedPlaceholder).toBe(true);

    // Refocus resumes immediately.
    await act(async () => {
      publishWindowActive?.(true);
    });
    expect(harness.latest.paused).toBe(false);
  });

  it("never pauses when disabled (remote video tracks)", async () => {
    const harness = renderHarness();
    await harness.render({ enabled: false, manuallyPaused: true, pauseWhenUnfocused: true });
    await act(async () => publishWindowVisible?.(false));
    expect(harness.latest.paused).toBe(false);
    expect(harness.latest.reason).toBeNull();
  });
});
