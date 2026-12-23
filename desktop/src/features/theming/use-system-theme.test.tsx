// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SystemThemeSnapshot } from "@/core/platform/system-theme";

const platformMocks = vi.hoisted(() => ({
  getSystemThemeColors: vi.fn<() => Promise<SystemThemeSnapshot>>(),
  subscribeSystemThemeColors: vi.fn<(listener: (snapshot: SystemThemeSnapshot) => void) => () => void>(),
  listeners: new Set<(snapshot: SystemThemeSnapshot) => void>(),
}));

vi.mock("@/core/platform/system-theme", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/core/platform/system-theme")>(),
  getSystemThemeColors: platformMocks.getSystemThemeColors,
  subscribeSystemThemeColors: platformMocks.subscribeSystemThemeColors,
}));

import {
  resetSharedSystemThemeSnapshotForTests,
  useSystemThemeSnapshot,
} from "./use-system-theme";

function makeSnapshot(accentColor: string): SystemThemeSnapshot {
  return {
    platform: "win32",
    shouldUseDarkColors: true,
    inForcedColorsMode: false,
    shouldUseHighContrastColors: false,
    prefersReducedTransparency: false,
    accentColor,
    surfaces: null,
    supportsSystemColors: true,
    externalTheme: null,
    transparentMaterial: {
      supported: true,
      experimental: false,
      backend: "windows-acrylic",
      requiresRestart: false,
      windowTransparent: false,
    },
  };
}

describe("useSystemThemeSnapshot race protection", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetSharedSystemThemeSnapshotForTests();
    platformMocks.listeners.clear();
    platformMocks.getSystemThemeColors.mockReset();
    platformMocks.subscribeSystemThemeColors.mockImplementation((listener) => {
      platformMocks.listeners.add(listener);
      return () => {
        platformMocks.listeners.delete(listener);
      };
    });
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

  it("ignores a stale initial getSystemThemeColors response after a newer live push arrives", async () => {
    let resolveInitial!: (snapshot: SystemThemeSnapshot) => void;
    platformMocks.getSystemThemeColors.mockImplementation(
      () => new Promise<SystemThemeSnapshot>((resolve) => {
        resolveInitial = resolve;
      }),
    );

    function Probe() {
      const snapshot = useSystemThemeSnapshot();
      return createElement("div", { "data-testid": "accent" }, snapshot.accentColor ?? "none");
    }

    await act(async () => {
      root.render(createElement(Probe));
    });

    await act(async () => {
      for (const listener of platformMocks.listeners) {
        listener(makeSnapshot("#00ff00"));
      }
    });
    expect(container.querySelector('[data-testid="accent"]')?.textContent).toBe("#00ff00");

    // Stale initial IPC pull resolves later with an older accent color -> must not overwrite #00ff00.
    await act(async () => {
      resolveInitial(makeSnapshot("#ff0000"));
      await Promise.resolve();
    });
    expect(container.querySelector('[data-testid="accent"]')?.textContent).toBe("#00ff00");
  });
});
