// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SystemThemeSnapshot } from "@/core/platform/system-theme";
import {
  resetSharedSystemThemeSnapshotForTests,
  updateSharedSystemThemeSnapshot,
} from "@/features/theming";

vi.mock("@/hooks/use-preference", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-preference")>();
  return {
    ...actual,
    usePreference: (_key: string, fallback: unknown) => ({
      value: fallback,
      setValue: vi.fn(async () => undefined),
      isLoading: false,
      loadFailed: false,
    }),
  };
});

vi.mock("@/features/settings/model/use-toggle-setting", () => ({
  useToggleSetting: (setting: { defaultValue: boolean }) => ({
    value: setting.defaultValue,
    setValue: vi.fn(async () => undefined),
    isLoading: false,
    isAvailable: true,
  }),
}));

import { ThemeSettingsControls } from "./theme-settings-controls";

function makeSnapshot(
  overrides: Partial<SystemThemeSnapshot> = {},
): SystemThemeSnapshot {
  return {
    platform: "linux",
    shouldUseDarkColors: true,
    inForcedColorsMode: false,
    shouldUseHighContrastColors: false,
    prefersReducedTransparency: false,
    accentColor: null,
    surfaces: null,
    supportsSystemColors: false,
    externalTheme: {
      status: "missing",
      filePath: "/home/alice/.config/tungstn/theme.json",
    },
    transparentMaterial: {
      supported: false,
      experimental: false,
      backend: "unsupported",
      requiresRestart: false,
      windowTransparent: false,
    },
    ...overrides,
  };
}

describe("ThemeSettingsControls external theme file visibility", () => {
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
    resetSharedSystemThemeSnapshotForTests();
    vi.unstubAllGlobals();
  });

  function stubSystemTheme(snapshot: SystemThemeSnapshot): void {
    updateSharedSystemThemeSnapshot(snapshot);
    vi.stubGlobal("electronAPI", {
      getSystemThemeColors: vi.fn(async () => snapshot),
      onSystemThemeColorsChanged: vi.fn(() => () => undefined),
    });
  }

  it("hides the external theme.json option on Windows and macOS", async () => {
    for (const platform of ["win32", "darwin"] as const) {
      stubSystemTheme(
        makeSnapshot({
          platform,
          externalTheme: {
            status: "missing",
            filePath: "C:\\Users\\Alice\\AppData\\Roaming\\Tungstn\\theme.json",
          },
        }),
      );

      await act(async () => {
        root.render(createElement(ThemeSettingsControls));
        await Promise.resolve();
      });

      expect(container.textContent).not.toContain("Use external theme file");

      await act(async () => {
        root.unmount();
      });
      root = createRoot(container);
    }
  });

  it("shows the external theme.json option on Linux when available", async () => {
    stubSystemTheme(makeSnapshot({ platform: "linux" }));

    await act(async () => {
      root.render(createElement(ThemeSettingsControls));
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Use external theme file");
    expect(container.textContent).toContain("/home/alice/.config/tungstn/theme.json");
  });
});
