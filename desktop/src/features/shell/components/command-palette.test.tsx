// @vitest-environment happy-dom

import { act } from "react";
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAppCommands } from "@/app/register-app-commands";
import type { SystemThemeSnapshot } from "@/core/platform/system-theme";
import { useShellStore } from "../state/shell-store";
import { CommandPalette } from "./command-palette";

registerAppCommands();

const toggleMocks = vi.hoisted(() => ({
  setValue: vi.fn(async () => undefined),
}));

vi.mock("@/features/settings/model/use-toggle-setting", () => ({
  useToggleSetting: () => ({
    value: false,
    setValue: toggleMocks.setValue,
    isLoading: false,
    isAvailable: true,
  }),
}));

describe("CommandPalette settings", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    toggleMocks.setValue.mockClear();
    useShellStore.setState({
      commandPaletteOpen: true,
      settingsOverlayStack: [],
      settingsOverlayClosing: false,
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    useShellStore.setState({
      commandPaletteOpen: false,
      settingsOverlayStack: [],
      settingsOverlayClosing: false,
    });
  });

  it("fuzzy-searches registered settings and toggles simple preferences inline", async () => {
    await renderPalette();

    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search conversations, commands and settings"]',
    );
    expect(input).not.toBeNull();

    await setInputValue(input, "apperance");

    const toggleItem = getVisibleItem("Follow system appearance");
    expect(toggleItem).not.toBeNull();
    expect(toggleItem?.querySelector("svg")).not.toBeNull();
    expect(toggleItem?.querySelector('[data-slot="switch"]')).not.toBeNull();

    await act(async () => {
      toggleItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(toggleMocks.setValue).toHaveBeenCalledWith(true);
    expect(useShellStore.getState().commandPaletteOpen).toBe(true);
  });

  it("opens rich settings at their registered target", async () => {
    await renderPalette();
    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search conversations, commands and settings"]',
    );

    await setInputValue(input, "video bitrate");
    const routeItem = getVisibleItem("Screen sharing");
    expect(routeItem).not.toBeNull();
    expect(routeItem?.querySelectorAll("svg")).toHaveLength(2);

    await act(async () => {
      routeItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(useShellStore.getState().commandPaletteOpen).toBe(false);
    expect(useShellStore.getState().settingsOverlayStack).toEqual([
      {
        kind: "account",
        initialSectionId: "voice",
        initialTargetId: "voice.video-quality",
      },
    ]);
  });

  it.each([
    ["codec", "Screen sharing", "voice", "voice.video-quality"],
    ["check for updates", "Release Information", "about", "about.release"],
    ["acknowledgements", "Project Links", "about", "about.project-links"],
    ["open source", "Project Links", "about", "about.project-links"],
    ["notices", "Project Links", "about", "about.project-links"],
    ["download only", "Automatic update behavior", "general", "general.update-behavior"],
    ["startup", "On startup", "general", "general.startup-view"],
    ["inbox", "On startup", "general", "general.startup-view"],
  ])("opens the registered setting for the %s search alias", async (query, title, sectionId, targetId) => {
    vi.stubGlobal("electronAPI", { updates: {} });
    await renderPalette();
    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search conversations, commands and settings"]',
    );

    await setInputValue(input, query);
    let routeItem = getVisibleItem(title);
    for (let step = 0; !routeItem && step < 5; step += 1) {
      await act(async () => {
        input?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" }));
      });
      routeItem = getVisibleItem(title);
    }
    expect(routeItem).not.toBeNull();

    await act(async () => {
      routeItem?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(useShellStore.getState().settingsOverlayStack).toEqual([
      {
        kind: "account",
        initialSectionId: sectionId,
        initialTargetId: targetId,
      },
    ]);
  });

  it("finds commands by aliases", async () => {
    await renderPalette();
    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search conversations, commands and settings"]',
    );

    await setInputValue(input, "preferences");

    expect(getVisibleItem("Open settings")).not.toBeNull();

    await setInputValue(input, "inbox");
    expect(getVisibleItem("Open Inbox")).not.toBeNull();
  });

  it("subtly highlights the matched title characters", async () => {
    await renderPalette();
    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search conversations, commands and settings"]',
    );

    await setInputValue(input, "setings");

    const commandItem = getVisibleItem("Open settings");
    const title = commandItem?.querySelector(".font-medium");
    const highlights = Array.from(title?.querySelectorAll("mark") ?? []);
    const highlightedText = highlights
      .map((mark) => mark.textContent)
      .join("");
    expect(highlightedText).toBe("setings");
    expect(highlights.every((mark) => mark.classList.contains("text-primary-foreground"))).toBe(true);
  });

  it("virtualizes the complete result set without truncation notices", async () => {
    await renderPalette();

    const items = Array.from(
      document.body.querySelectorAll<HTMLElement>("[data-command-palette-item]"),
    );
    const completeResultCount = Number(items[0]?.getAttribute("aria-setsize"));
    expect(completeResultCount).toBeGreaterThan(20);
    expect(items.length).toBeLessThan(completeResultCount);
    expect(document.body.textContent).not.toContain("Search to find all");
    expect(document.body.textContent).not.toContain("Showing the 20 best matches");
  });

  it("runs the selected result from the search input", async () => {
    await renderPalette();
    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search conversations, commands and settings"]',
    );

    await setInputValue(input, "video bitrate");
    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" }));
    });

    expect(useShellStore.getState().commandPaletteOpen).toBe(false);
    expect(useShellStore.getState().settingsOverlayStack[0]).toEqual({
      kind: "account",
      initialSectionId: "voice",
      initialTargetId: "voice.video-quality",
    });
  });

  it("navigates across virtualized results while focus stays in the input", async () => {
    await renderPalette();
    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search conversations, commands and settings"]',
    );

    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "End" }));
    });

    const selectedItem = document.body.querySelector<HTMLElement>(
      '[data-command-palette-item][aria-selected="true"]',
    );
    expect(selectedItem).not.toBeNull();
    expect(selectedItem?.getAttribute("aria-posinset"))
      .toBe(selectedItem?.getAttribute("aria-setsize"));
    expect(input?.getAttribute("aria-activedescendant")).toBe(selectedItem?.id);
  });

  it("clamps dialog height/width to the viewport and wraps long unmatched search queries", async () => {
    await renderPalette();

    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']");
    expect(dialog?.className).toContain("w-[calc(100vw-2rem)]");
    expect(dialog?.className).toContain("max-h-[calc(100dvh-2rem)]");
    expect(dialog?.className).toContain("flex-col");
    expect(dialog?.className).toContain("overflow-hidden");

    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search conversations, commands and settings"]',
    );
    await setInputValue(input, "z".repeat(120));

    const emptyStatus = dialog?.querySelector<HTMLElement>("[role='status']");
    expect(emptyStatus?.className).toContain("wrap-anywhere");
  });

  it("shows Use external theme file only on Linux when externalTheme is available", async () => {
    const baseSnapshot = {
      shouldUseDarkColors: true,
      inForcedColorsMode: false,
      shouldUseHighContrastColors: false,
      prefersReducedTransparency: false,
      accentColor: null,
      surfaces: null,
      supportsSystemColors: false,
      transparentMaterial: {
        supported: false,
        experimental: false,
        backend: "unsupported" as const,
        requiresRestart: false,
        windowTransparent: false,
      },
    };

    const winSnapshot: SystemThemeSnapshot = {
      ...baseSnapshot,
      platform: "win32",
      externalTheme: null,
    };
    let pushTheme: ((snapshot: SystemThemeSnapshot) => void) | null = null;
    vi.stubGlobal("electronAPI", {
      getSystemThemeColors: vi.fn(async () => winSnapshot),
      onSystemThemeColorsChanged: vi.fn((listener: (snapshot: SystemThemeSnapshot) => void) => {
        pushTheme = listener;
        return () => {
          if (pushTheme === listener) pushTheme = null;
        };
      }),
    });

    await renderPalette();
    const input = document.body.querySelector<HTMLInputElement>(
      'input[placeholder="Search conversations, commands and settings"]',
    );
    await setInputValue(input, "external theme");
    expect(getVisibleItem("Use external theme file")).toBeNull();

    await act(async () => {
      pushTheme?.({
        ...baseSnapshot,
        platform: "linux",
        externalTheme: { status: "missing", filePath: "/home/alice/.config/tungstn/theme.json" },
      });
    });
    expect(getVisibleItem("Use external theme file")).not.toBeNull();
  });

  async function renderPalette(): Promise<void> {
    await act(async () => {
      root.render(createElement(CommandPalette));
    });
  }

  async function setInputValue(
    input: HTMLInputElement | null,
    value: string,
  ): Promise<void> {
    expect(input).not.toBeNull();
    const valueSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;

    await act(async () => {
      valueSetter?.call(input, value);
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  function getVisibleItem(label: string): HTMLElement | null {
    return (
      Array.from(
        document.body.querySelectorAll<HTMLElement>("[data-command-palette-item]"),
      ).find(
        (item) => item.textContent?.includes(label),
      ) ?? null
    );
  }
});
