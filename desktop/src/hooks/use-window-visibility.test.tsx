// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useShellStore } from "@/features/shell";
import {
  useWindowVisibility,
  useWorkspaceHiddenBehindSettings,
} from "./use-window-visibility";

function setDocumentVisibilityState(state: DocumentVisibilityState): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
}

describe("useWindowVisibility", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    setDocumentVisibilityState("visible");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    Reflect.deleteProperty(window, "electronAPI");
    setDocumentVisibilityState("visible");
  });

  it("defaults to visible outside Electron and tracks document visibilitychange", async () => {
    function Harness() {
      const state = useWindowVisibility();
      return createElement(
        "output",
        null,
        `${state.windowVisible}:${state.documentVisible}:${state.visible}`,
      );
    }

    await act(async () => {
      root.render(createElement(Harness));
    });
    expect(container.textContent).toBe("true:true:true");

    await act(async () => {
      setDocumentVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(container.textContent).toBe("true:false:false");

    await act(async () => {
      setDocumentVisibilityState("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(container.textContent).toBe("true:true:true");
  });

  it("subscribes to Electron window visibility independently of document visibility", async () => {
    let publishWindowVisible: ((visible: boolean) => void) | null = null;
    const unsubscribe = vi.fn();
    let resolveInitial: ((visible: boolean) => void) | null = null;
    const initialPromise = new Promise<boolean>((resolve) => {
      resolveInitial = resolve;
    });

    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: {
        getWindowVisible: vi.fn(() => initialPromise),
        onWindowVisibleChanged: vi.fn((callback: (visible: boolean) => void) => {
          publishWindowVisible = callback;
          return unsubscribe;
        }),
      },
    });

    function Harness() {
      const state = useWindowVisibility();
      return createElement(
        "output",
        null,
        `${state.windowVisible}:${state.documentVisible}:${state.visible}`,
      );
    }

    await act(async () => {
      root.render(createElement(Harness));
    });
    expect(container.textContent).toBe("true:true:true");

    // Push event arrives before initial getWindowVisible() resolves — stale initial value must not clobber it.
    await act(async () => {
      publishWindowVisible?.(false);
    });
    expect(container.textContent).toBe("false:true:false");

    await act(async () => {
      resolveInitial?.(true);
      await Promise.resolve();
    });
    expect(container.textContent).toBe("false:true:false");

    await act(async () => {
      publishWindowVisible?.(true);
    });
    expect(container.textContent).toBe("true:true:true");

    // Document occlusion sets documentVisible=false while windowVisible stays true.
    await act(async () => {
      setDocumentVisibilityState("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(container.textContent).toBe("true:false:false");

    await act(async () => root.unmount());
    expect(unsubscribe).toHaveBeenCalledOnce();
    root = createRoot(container);
  });

  it("tracks workspaceHiddenBehindSettings from the shell overlay state", async () => {
    useShellStore.setState({
      settingsOverlayStack: [],
      settingsOverlayClosing: false,
    });

    function Harness() {
      return createElement("output", null, String(useWorkspaceHiddenBehindSettings()));
    }

    try {
      await act(async () => {
        root.render(createElement(Harness));
      });
      expect(container.textContent).toBe("false");

      await act(async () => {
        useShellStore.getState().openSettings("voice");
      });
      expect(container.textContent).toBe("true");

      await act(async () => {
        useShellStore.setState({ settingsOverlayClosing: true });
      });
      expect(container.textContent).toBe("false");
    } finally {
      useShellStore.setState({
        settingsOverlayStack: [],
        settingsOverlayClosing: false,
      });
    }
  });
});
