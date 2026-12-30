// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SystemThemeSnapshot } from "@/core/platform/system-theme";
import {
  resetSharedSystemThemeSnapshotForTests,
  updateSharedSystemThemeSnapshot,
} from "@/features/theming";
import { preferenceKeys } from "@/hooks/use-preference";

const preferenceMocks = vi.hoisted(() => ({
  setValueByKey: new Map<string, ReturnType<typeof vi.fn>>(),
  getSetter(key: string) {
    let setter = this.setValueByKey.get(key);
    if (!setter) {
      setter = vi.fn(async () => undefined);
      this.setValueByKey.set(key, setter);
    }
    return setter;
  },
  reset() {
    this.setValueByKey.clear();
  },
}));

vi.mock("@/hooks/use-preference", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-preference")>();
  return {
    ...actual,
    usePreference: (key: string, fallback: unknown) => ({
      value: fallback,
      setValue: preferenceMocks.getSetter(key),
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
    preferenceMocks.reset();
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

describe("ThemeSettingsControls custom color pickers", () => {
  let container: HTMLDivElement;
  let root: Root;
  let rafQueue: Array<{ id: number; callback: FrameRequestCallback }>;
  let nextRafId: number;
  let rafSpy: ReturnType<typeof vi.spyOn>;
  let cancelRafSpy: ReturnType<typeof vi.spyOn>;

  function flushRaf() {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const entry of batch) {
      entry.callback(performance.now());
    }
  }

  function stubSystemTheme(snapshot: SystemThemeSnapshot): void {
    updateSharedSystemThemeSnapshot(snapshot);
    vi.stubGlobal("electronAPI", {
      getSystemThemeColors: vi.fn(async () => snapshot),
      onSystemThemeColorsChanged: vi.fn(() => () => undefined),
    });
  }

  beforeEach(() => {
    preferenceMocks.reset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    rafQueue = [];
    nextRafId = 1;
    rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback: FrameRequestCallback) => {
        const id = nextRafId++;
        rafQueue.push({ id, callback });
        return id;
      });
    cancelRafSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation((id: number) => {
        rafQueue = rafQueue.filter((entry) => entry.id !== id);
      });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    rafSpy.mockRestore();
    cancelRafSpy.mockRestore();
    resetSharedSystemThemeSnapshotForTests();
    vi.unstubAllGlobals();
  });

  it("renders ColorPickerPopover triggers without native color inputs and commits theme updates only on pointerup", async () => {
    stubSystemTheme(makeSnapshot({ platform: "linux" }));

    await act(async () => {
      root.render(createElement(ThemeSettingsControls));
      await Promise.resolve();
    });

    expect(container.querySelector('input[type="color"]')).toBeNull();
    const triggers = container.querySelectorAll<HTMLButtonElement>(
      '[data-slot="color-picker-trigger"]',
    );
    expect(triggers).toHaveLength(3);

    const primaryTrigger = container.querySelector<HTMLButtonElement>(
      '[data-slot="color-picker-trigger"][aria-label="Primary accent"]',
    )!;
    expect(primaryTrigger).not.toBeNull();

    const setCustomColors = preferenceMocks.getSetter(preferenceKeys.themeCustomColors);
    expect(setCustomColors).not.toHaveBeenCalled();

    await act(async () => {
      primaryTrigger.click();
    });

    const svPlane = document.body.querySelector<HTMLDivElement>(
      '[data-slot="color-picker-sv"]',
    )!;
    expect(svPlane).not.toBeNull();
    vi.spyOn(svPlane, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      width: 200,
      height: 100,
      right: 200,
      bottom: 100,
      toJSON: () => ({}),
    });

    svPlane.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 9,
        isPrimary: true,
        clientX: 40,
        clientY: 60,
      }),
    );
    svPlane.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 9,
        isPrimary: true,
        clientX: 120,
        clientY: 30,
      }),
    );
    svPlane.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        cancelable: true,
        button: 0,
        pointerId: 9,
        isPrimary: true,
        clientX: 180,
        clientY: 10,
      }),
    );
    flushRaf();

    // Dragging must NOT spam theme preference updates per pixel
    expect(setCustomColors).not.toHaveBeenCalled();

    await act(async () => {
      svPlane.dispatchEvent(
        new PointerEvent("pointerup", {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 9,
          isPrimary: true,
        }),
      );
    });

    expect(setCustomColors).toHaveBeenCalledTimes(1);
    const saved = JSON.parse(setCustomColors.mock.calls[0]?.[0] as string) as {
      primary?: string;
    };
    expect(saved.primary).toMatch(/^#[0-9A-F]{6}$/);
  });

  it("does not write overrides on untouched blur and disables pickers when disabled", async () => {
    stubSystemTheme(makeSnapshot({ platform: "linux" }));

    await act(async () => {
      root.render(createElement(ThemeSettingsControls));
      await Promise.resolve();
    });

    const setCustomColors = preferenceMocks.getSetter(preferenceKeys.themeCustomColors);
    const primaryLabel = [...container.querySelectorAll("label")].find(
      (label) => label.textContent === "Primary accent",
    )!;
    const primaryHexInput = document.getElementById(
      primaryLabel.htmlFor,
    ) as HTMLInputElement;

    await act(async () => {
      primaryHexInput.focus();
      primaryHexInput.blur();
    });
    expect(setCustomColors).not.toHaveBeenCalled();

    await act(async () => {
      root.render(createElement(ThemeSettingsControls, { disabled: true }));
      await Promise.resolve();
    });

    const triggers = container.querySelectorAll<HTMLButtonElement>(
      '[data-slot="color-picker-trigger"]',
    );
    expect(triggers).toHaveLength(3);
    for (const trigger of triggers) {
      expect(trigger.disabled).toBe(true);
    }
    const hexInputs = container.querySelectorAll<HTMLInputElement>("input");
    expect(hexInputs).toHaveLength(3);
    for (const input of hexInputs) {
      expect(input.disabled).toBe(true);
    }
  });
});
