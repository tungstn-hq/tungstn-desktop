// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  RestartAppResult,
  SystemThemeSnapshot,
} from "@/core/platform/system-theme";

const platformMocks = vi.hoisted(() => ({
  restartForWindowTheme: vi.fn<() => Promise<RestartAppResult>>(),
}));

vi.mock("@/core/platform/system-theme", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/core/platform/system-theme")>(),
  restartForWindowTheme: platformMocks.restartForWindowTheme,
}));

import { settings } from "@/features/settings/model/settings-registry";
import { TransparentMaterialCard } from "./transparent-material-card";

function makeSnapshot(
  overrides: Partial<SystemThemeSnapshot> = {},
): SystemThemeSnapshot {
  return {
    platform: "darwin",
    shouldUseDarkColors: true,
    inForcedColorsMode: false,
    shouldUseHighContrastColors: false,
    prefersReducedTransparency: false,
    accentColor: "#0a84ff",
    surfaces: null,
    supportsSystemColors: true,
    externalTheme: null,
    transparentMaterial: {
      supported: true,
      experimental: false,
      backend: "macos-vibrancy",
      requiresRestart: false,
      windowTransparent: false,
    },
    ...overrides,
  };
}

describe("TransparentMaterialCard", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    platformMocks.restartForWindowTheme.mockReset();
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

  it("disables the switch with unsupported notice when platform is unsupported", async () => {
    await act(async () => {
      root.render(
        createElement(TransparentMaterialCard, {
          systemSnapshot: makeSnapshot({
            platform: "linux",
            transparentMaterial: {
              supported: false,
              experimental: false,
              backend: "unsupported",
              requiresRestart: false,
              windowTransparent: false,
            },
          }),
          enabled: false,
          disabled: false,
          onEnabledChange: async () => {},
        }),
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>('button[role="switch"]');
    expect(toggle?.disabled).toBe(true);
    expect(container.textContent).toContain(
      "Transparent window material is available on macOS, Windows 11 (22H2+), and Linux Wayland sessions.",
    );
    expect(container.textContent).not.toContain("Experimental");
  });

  it("shows experimental badge, Wayland compositor tip, and restart actions on Linux Wayland", async () => {
    const waylandOpaque = makeSnapshot({
      platform: "linux",
      transparentMaterial: {
        supported: true,
        experimental: true,
        backend: "linux-wayland-alpha",
        requiresRestart: true,
        windowTransparent: false,
      },
    });

    platformMocks.restartForWindowTheme.mockResolvedValueOnce({
      started: false,
      reason: "active-transfers",
    });

    await act(async () => {
      root.render(
        createElement(TransparentMaterialCard, {
          systemSnapshot: waylandOpaque,
          enabled: true,
          disabled: false,
          onEnabledChange: async () => {},
        }),
      );
    });

    expect(container.textContent).toContain("Experimental");
    expect(container.textContent).toContain("Restart Tungstn to apply transparent window material.");
    expect(container.textContent).toContain("chat.tungstn");

    const restartButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Restart now"),
    );
    expect(restartButton).toBeTruthy();

    await act(async () => {
      restartButton?.click();
      await Promise.resolve();
    });
    expect(platformMocks.restartForWindowTheme).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(
      "Wait for active downloads or uploads to finish before restarting.",
    );

    // Toggling OFF while the running window is still transparent shows opaque-restored restart notice.
    platformMocks.restartForWindowTheme.mockResolvedValueOnce({
      started: false,
      reason: "dev-mode",
    });

    await act(async () => {
      root.render(
        createElement(TransparentMaterialCard, {
          systemSnapshot: {
            ...waylandOpaque,
            transparentMaterial: {
              ...waylandOpaque.transparentMaterial,
              windowTransparent: true,
            },
          },
          enabled: false,
          disabled: false,
          onEnabledChange: async () => {},
        }),
      );
    });

    expect(container.textContent).toContain(
      "Opaque chrome restored. Restart Tungstn to disable the transparent window surface completely.",
    );

    const disableRestartButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Restart now"),
    );
    await act(async () => {
      disableRestartButton?.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Quit and relaunch Tungstn to apply this change.");
  });

  it("shows accessibility paused callout while keeping the switch enabled to turn off", async () => {
    await act(async () => {
      root.render(
        createElement(TransparentMaterialCard, {
          systemSnapshot: makeSnapshot({
            prefersReducedTransparency: true,
          }),
          enabled: true,
          disabled: false,
          onEnabledChange: async () => {},
        }),
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>('button[role="switch"]');
    expect(toggle?.disabled).toBe(false);
    expect(container.textContent).toContain(
      "Paused while your system's Reduce Transparency or High Contrast setting is enabled.",
    );
  });

  it("routes from Command Palette and clears stale restart feedback when restart notice hides externally", async () => {
    expect(settings.appearance.transparentMaterial.paletteMode).toBe("route");

    const waylandOpaque = makeSnapshot({
      platform: "linux",
      transparentMaterial: {
        supported: true,
        experimental: true,
        backend: "linux-wayland-alpha",
        requiresRestart: true,
        windowTransparent: false,
      },
    });

    platformMocks.restartForWindowTheme.mockResolvedValueOnce({
      started: false,
      reason: "active-transfers",
    });

    await act(async () => {
      root.render(
        createElement(TransparentMaterialCard, {
          systemSnapshot: waylandOpaque,
          enabled: true,
          disabled: false,
          onEnabledChange: async () => {},
        }),
      );
    });

    const restartButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Restart now"),
    );
    await act(async () => {
      restartButton?.click();
      await Promise.resolve();
    });
    expect(container.textContent).toContain(
      "Wait for active downloads or uploads to finish before restarting.",
    );

    // When OS Reduce Transparency hides the restart notice externally, stale feedback must disappear too.
    await act(async () => {
      root.render(
        createElement(TransparentMaterialCard, {
          systemSnapshot: { ...waylandOpaque, prefersReducedTransparency: true },
          enabled: true,
          disabled: false,
          onEnabledChange: async () => {},
        }),
      );
    });
    expect(container.textContent).not.toContain("Restart now");
    expect(container.textContent).not.toContain(
      "Wait for active downloads or uploads to finish before restarting.",
    );

    // Aborted relaunch without reason (e.g. QuitPreparation already showed an error dialog) shows no manual notice.
    platformMocks.restartForWindowTheme.mockResolvedValueOnce({ started: false });
    await act(async () => {
      root.render(
        createElement(TransparentMaterialCard, {
          systemSnapshot: waylandOpaque,
          enabled: true,
          disabled: false,
          onEnabledChange: async () => {},
        }),
      );
    });
    const retryButton = Array.from(container.querySelectorAll("button")).find((btn) =>
      btn.textContent?.includes("Restart now"),
    );
    await act(async () => {
      retryButton?.click();
      await Promise.resolve();
    });
    expect(container.textContent).not.toContain("Quit and relaunch Tungstn to apply this change.");
  });

  it("describes Windows Acrylic material on supported Windows 11 systems", async () => {
    await act(async () => {
      root.render(
        createElement(TransparentMaterialCard, {
          systemSnapshot: makeSnapshot({
            platform: "win32",
            transparentMaterial: {
              supported: true,
              experimental: false,
              backend: "windows-acrylic",
              requiresRestart: false,
              windowTransparent: false,
            },
          }),
          enabled: true,
          disabled: false,
          onEnabledChange: async () => {},
        }),
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>('button[role="switch"]');
    expect(toggle?.disabled).toBe(false);
    expect(container.textContent).toContain(
      "Make the top bar and space rail use Windows Acrylic material.",
    );
  });
});
