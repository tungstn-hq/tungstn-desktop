// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyResolvedThemeToDocument,
  getResolvedThemePreset,
  resolveTheme,
  subscribeResolvedThemePreset,
  type ThemePresetId,
} from "@/features/theming";
import { AboutSettingsSection, getThemedMascotImage } from "./about-settings";
import { GeneralSettingsSection } from "./general-settings";
import type { DesktopUpdateApi, DesktopUpdateMode, DesktopUpdateStatus } from "../../../../electron/desktop-update-types";
import type { BundledLicenseDocument, BundledLicenseEntry } from "../../../../electron/bundled-licenses-types";

const sampleLicenseEntries: BundledLicenseEntry[] = [
  {
    id: "licensing-overview",
    title: "Tungstn Licensing & Distribution",
    category: "tungstn",
    license: "GPL-3.0-only",
    path: "LICENSING.md",
    summary: "Project licensing policy and third-party notices.",
    available: true,
  },
  {
    id: "chiptune3",
    title: "chiptune3 / libopenmpt",
    category: "audio",
    license: "MIT",
    path: "chiptune3/LICENSE",
    summary: "MIT license for chiptune3 and OpenMPT BSD attribution.",
    available: true,
  },
  {
    id: "font:bungee",
    title: "Bungee",
    category: "fonts",
    license: "OFL-1.1",
    path: "username-fonts/bungee/OFL.txt",
    summary: "SIL Open Font License 1.1 notice for the Bungee username font.",
    available: true,
  },
];

const sampleLicenseDocuments: Record<string, BundledLicenseDocument> = {
  "licensing-overview": {
    ...sampleLicenseEntries[0]!,
    content: "# Tungstn licensing and distribution\nCombined desktop app: GPL-3.0-only.",
  },
  chiptune3: {
    ...sampleLicenseEntries[1]!,
    content: "All code in this project is MIT (X11) licensed. Compiled libopenmpt uses OpenMPT BSD.",
  },
  "font:bungee": {
    ...sampleLicenseEntries[2]!,
    content: "SIL OPEN FONT LICENSE Version 1.1 - Bungee",
  },
};

function setSearchInputValue(input: HTMLInputElement, value: string): void {
  const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  valueSetter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("AboutSettingsSection", () => {
  let container: HTMLDivElement;
  let root: Root;
  let electronApiDescriptor: PropertyDescriptor | undefined;
  let openExternal: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    delete document.documentElement.dataset.themePreset;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    openExternal = vi.fn();
    electronApiDescriptor = Object.getOwnPropertyDescriptor(window, "electronAPI");
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { openExternal },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    delete document.documentElement.dataset.themePreset;
    if (electronApiDescriptor) {
      Object.defineProperty(window, "electronAPI", electronApiDescriptor);
    } else {
      Reflect.deleteProperty(window, "electronAPI");
    }
  });

  it("shows release details and opens project links externally", async () => {
    await act(async () => {
      root.render(createElement(AboutSettingsSection));
    });

    expect(container.textContent).toContain("Tungstn Desktop");
    expect(container.textContent).toContain("Version");
    expect(container.textContent).toContain(__TUNGSTN_APP_VERSION__);
    expect(container.textContent).toContain("Commit");
    expect(container.textContent).toContain("GPL-3.0-only");
    expect(container.textContent).toContain("tungstn-desktop");
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.querySelector('img[alt="Tungstn mascot"]')).not.toBeNull();

    const releaseNotesButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("Release Notes"),
    );
    expect(releaseNotesButton).toBeDefined();

    await act(async () => {
      releaseNotesButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(openExternal).toHaveBeenCalledWith(
      "https://github.com/tungstn-hq/tungstn-desktop/releases",
    );
  });

  it("checks updates in About and changes update behavior in Behavior & Media", async () => {
    let status: DesktopUpdateStatus = { phase: "idle", mode: "manual" };
    const listeners = new Set<(value: DesktopUpdateStatus) => void>();
    const setMode = vi.fn(async (mode: DesktopUpdateMode) => {
      status = { ...status, mode };
      for (const listener of listeners) listener(status);
    });
    const check = vi.fn(async () => {});
    const updates: DesktopUpdateApi = {
      status: async () => status, setMode, check, restart: vi.fn(), openReleases: vi.fn(), online: vi.fn(),
      onStatus(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
    Object.defineProperty(window, "electronAPI", { configurable: true, value: { openExternal, updates } });
    await act(async () => { root.render(createElement(AboutSettingsSection)); });
    expect(container.querySelector("#desktop-update-mode")).toBeNull();
    const manualCheck = [...container.querySelectorAll("button")].find(button => button.textContent === "Check for updates")!;
    await act(async () => { manualCheck.click(); });
    expect(check).toHaveBeenCalledOnce();
    await act(async () => { root.render(createElement(GeneralSettingsSection)); });
    const trigger = container.querySelector<HTMLButtonElement>('[data-setting-id="setting-general.update-behavior"] #desktop-update-mode')!;
    expect(trigger.textContent).toContain("Disable automatic updates");
    async function select(label: string) {
      await act(async () => {
        trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      });
      const item = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(option => option.textContent === label);
      expect(item).toBeDefined();
      await act(async () => {
        item!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
    }
    await select("Download only");
    expect(setMode).toHaveBeenCalledWith("download-only");
    expect(trigger.textContent).toContain("Download only");
    setMode.mockRejectedValueOnce(new Error("disk full"));
    await select("Auto-update");
    expect(trigger.textContent).toContain("Download only");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Couldn’t save");
  });

  it("opens License & Notices offline, filters and expands bundled notices, and opens GitHub links on demand", async () => {
    const listBundledLicenses = vi.fn(async () => sampleLicenseEntries);
    const readBundledLicense = vi.fn(async (id: string) => sampleLicenseDocuments[id]!);

    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { openExternal, listBundledLicenses, readBundledLicense },
    });

    await act(async () => {
      root.render(createElement(AboutSettingsSection));
    });

    const licenseTrigger = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("License & Notices"),
    );
    expect(licenseTrigger).toBeDefined();

    await act(async () => {
      licenseTrigger?.focus();
      licenseTrigger?.click();
    });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain("License & Notices");
    expect(dialog?.textContent).toContain("GPL-3.0-only");
    expect(dialog?.textContent).toContain("free of charge");
    expect(dialog?.textContent).toContain("Tungstn Licensing & Distribution");
    expect(dialog?.textContent).toContain("chiptune3 / libopenmpt");
    expect(dialog?.textContent).toContain("Bungee");
    expect(listBundledLicenses).toHaveBeenCalledOnce();
    expect(readBundledLicense).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();

    const searchInput = dialog?.querySelector<HTMLInputElement>('input[type="search"]');
    expect(searchInput).not.toBeNull();
    await act(async () => {
      setSearchInputValue(searchInput!, "chiptune");
    });

    expect(dialog?.textContent).toContain("chiptune3 / libopenmpt");
    expect(dialog?.textContent).not.toContain("Tungstn Licensing & Distribution");

    const noticeButton = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent?.includes("chiptune3 / libopenmpt"),
    );
    expect(noticeButton).toBeDefined();

    await act(async () => {
      noticeButton?.click();
    });

    expect(readBundledLicense).toHaveBeenCalledTimes(1);
    expect(readBundledLicense).toHaveBeenCalledWith("chiptune3");
    const pre = dialog?.querySelector("pre");
    expect(pre?.textContent).toContain("MIT (X11) licensed");
    expect(openExternal).not.toHaveBeenCalled();

    // Collapsing and re-expanding uses the cached notice document without another IPC read.
    await act(async () => {
      noticeButton?.click();
    });
    await act(async () => {
      noticeButton?.click();
    });
    expect(readBundledLicense).toHaveBeenCalledTimes(1);

    const licensingMdButton = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent?.includes("View LICENSING.md on GitHub"),
    );
    const releaseSourcesButton = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent?.includes("Release Source Archives"),
    );
    expect(licensingMdButton).toBeDefined();
    expect(releaseSourcesButton).toBeDefined();

    await act(async () => {
      licensingMdButton?.click();
      releaseSourcesButton?.click();
    });

    expect(openExternal).toHaveBeenNthCalledWith(1, "https://github.com/tungstn-hq/tungstn-desktop/blob/main/LICENSING.md");
    expect(openExternal).toHaveBeenNthCalledWith(2, "https://github.com/tungstn-hq/tungstn-desktop/releases");
  });

  it("dismisses License & Notices on Escape and Close button while returning focus to the trigger", async () => {
    const listBundledLicenses = vi.fn(async () => sampleLicenseEntries);
    const readBundledLicense = vi.fn(async (id: string) => sampleLicenseDocuments[id]!);

    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { openExternal, listBundledLicenses, readBundledLicense },
    });

    await act(async () => {
      root.render(createElement(AboutSettingsSection));
    });

    const licenseTrigger = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("License & Notices"),
    );
    expect(licenseTrigger).toBeDefined();

    await act(async () => {
      licenseTrigger?.focus();
      licenseTrigger?.click();
    });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.hasAttribute("data-settings-overlay")).toBe(false);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(licenseTrigger);
    });

    await act(async () => {
      licenseTrigger?.click();
    });

    const reopenedDialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(reopenedDialog).not.toBeNull();

    const closeButton = Array.from(reopenedDialog?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent === "Close",
    );
    expect(closeButton).toBeDefined();

    await act(async () => {
      closeButton?.click();
    });

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(licenseTrigger);
    });
  });

  it("shows a graceful fallback inside License & Notices when the desktop notice bridge is unavailable", async () => {
    await act(async () => {
      root.render(createElement(AboutSettingsSection));
    });

    const licenseTrigger = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("License & Notices"),
    );
    await act(async () => {
      licenseTrigger?.click();
    });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain("only available inside the desktop application");
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("collapses transitive npm dependencies until toggled or searched and opens upstream repository links", async () => {
    const entries: BundledLicenseEntry[] = [
      {
        id: "npm:dompurify@3.3.3",
        title: "dompurify",
        version: "3.3.3",
        category: "npm",
        license: "(MPL-2.0 OR Apache-2.0)",
        path: "LICENSES/third-party-npm.json#dompurify@3.3.3",
        summary: "Direct runtime dependency · Cure53",
        direct: true,
        repository: "https://github.com/cure53/DOMPurify",
        available: true,
      },
      {
        id: "npm:lru-cache@11.3.6",
        title: "lru-cache",
        version: "11.3.6",
        category: "npm",
        license: "BlueOak-1.0.0",
        path: "LICENSES/third-party-npm.json#lru-cache@11.3.6",
        summary: "Transitive dependency · Isaac Z. Schlueter",
        direct: false,
        repository: "https://github.com/isaacs/node-lru-cache",
        available: true,
      },
    ];
    const readBundledLicense = vi.fn(async (id: string): Promise<BundledLicenseDocument> => {
      const entry = entries.find((item) => item.id === id)!;
      return { ...entry, content: `Package: ${entry.title}\nLicense: ${entry.license}` };
    });

    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: {
        openExternal,
        listBundledLicenses: vi.fn(async () => entries),
        readBundledLicense,
      },
    });

    await act(async () => {
      root.render(createElement(AboutSettingsSection));
    });

    const licenseTrigger = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("License & Notices"),
    );
    await act(async () => {
      licenseTrigger?.click();
    });

    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.textContent).toContain("dompurify");
    expect(dialog?.textContent).not.toContain("lru-cache");

    const toggleTransitive = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent?.includes("Show 1 transitive"),
    );
    expect(toggleTransitive).toBeDefined();
    await act(async () => {
      toggleTransitive?.click();
    });
    expect(dialog?.textContent).toContain("lru-cache");

    const hideTransitive = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent?.includes("Show direct only"),
    );
    await act(async () => {
      hideTransitive?.click();
    });
    expect(dialog?.textContent).not.toContain("lru-cache");

    const searchInput = dialog?.querySelector<HTMLInputElement>('input[type="search"]');
    await act(async () => {
      setSearchInputValue(searchInput!, "BlueOak");
    });
    expect(dialog?.textContent).toContain("lru-cache");

    const lruButton = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent?.includes("lru-cache"),
    );
    await act(async () => {
      lruButton?.click();
    });

    const repoButton = Array.from(dialog?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent?.includes("Open upstream repository"),
    );
    expect(repoButton).toBeDefined();
    await act(async () => {
      repoButton?.click();
    });
    expect(openExternal).toHaveBeenCalledWith("https://github.com/isaacs/node-lru-cache");
  });

  it("renders the tungstn WebP mascot by default and live-switches both hero images for every theme preset", async () => {
    const defaultSrc = getThemedMascotImage("default");
    expect(defaultSrc).toContain("tungstn-T-tungstn.webp");
    expect(defaultSrc).not.toContain("tungstn-T.png");
    expect(getThemedMascotImage("system")).toBe(defaultSrc);
    expect(getThemedMascotImage(undefined)).toBe(defaultSrc);
    expect(getThemedMascotImage("not-a-preset")).toBe(defaultSrc);
    expect(getThemedMascotImage("__proto__")).toBe(defaultSrc);

    await act(async () => {
      root.render(createElement(AboutSettingsSection));
    });

    const getMascotImages = () => {
      const images = Array.from(container.querySelectorAll("img"));
      expect(images).toHaveLength(2);
      const narrow = images.find((img) => img.getAttribute("alt") === "");
      const desktop = images.find((img) => img.getAttribute("alt") === "Tungstn mascot");
      expect(narrow).toBeDefined();
      expect(desktop).toBeDefined();
      return [narrow!, desktop!] as const;
    };

    const assertBothImagesMatch = (expectedFragment: string) => {
      const [narrow, desktop] = getMascotImages();
      const narrowSrc = narrow.getAttribute("src") ?? "";
      const desktopSrc = desktop.getAttribute("src") ?? "";
      expect(narrowSrc).toContain(expectedFragment);
      expect(desktopSrc).toContain(expectedFragment);
      expect(narrowSrc).toBe(desktopSrc);
      expect(narrowSrc).not.toContain("tungstn-T.png");
      return desktopSrc;
    };

    // Unset data-theme-preset resolves to the default tungstn WebP mascot.
    const initialSrc = assertBothImagesMatch("tungstn-T-tungstn.webp");

    // Switching through all 6 non-default curated presets (same dark polarity)
    // live-updates both hero <img> tags to distinct matching WebP assets.
    const curatedPresets: readonly Exclude<ThemePresetId, "default" | "system">[] = [
      "glacier",
      "moss",
      "ember",
      "amethyst",
      "sakura",
      "oled",
    ];
    const seenSrcs = new Set<string>([initialSrc]);

    for (const presetId of curatedPresets) {
      await act(async () => {
        applyResolvedThemeToDocument(
          resolveTheme({ presetId, polarity: "dark", useSystemColors: false }),
          document.documentElement,
        );
      });
      const src = assertBothImagesMatch(`tungstn-T-${presetId}.webp`);
      expect(seenSrcs.has(src)).toBe(false);
      seenSrcs.add(src);
    }

    // "system" preset resolves back to tungstn-T-tungstn.webp.
    await act(async () => {
      applyResolvedThemeToDocument(
        resolveTheme({ presetId: "system", polarity: "dark", useSystemColors: false }),
        document.documentElement,
      );
    });
    assertBothImagesMatch("tungstn-T-tungstn.webp");

    // Direct external DOM mutations stay in sync via the preset MutationObserver.
    await act(async () => {
      document.documentElement.dataset.themePreset = "ember";
      await Promise.resolve();
    });
    assertBothImagesMatch("tungstn-T-ember.webp");

    // Invalid and unset data-theme-preset values fall back to tungstn-T-tungstn.webp.
    await act(async () => {
      document.documentElement.dataset.themePreset = "unknown-preset";
      await Promise.resolve();
    });
    assertBothImagesMatch("tungstn-T-tungstn.webp");

    await act(async () => {
      document.documentElement.dataset.themePreset = "sakura";
      await Promise.resolve();
    });
    assertBothImagesMatch("tungstn-T-sakura.webp");

    await act(async () => {
      delete document.documentElement.dataset.themePreset;
      await Promise.resolve();
    });
    assertBothImagesMatch("tungstn-T-tungstn.webp");
    expect(getResolvedThemePreset()).toBe("default");
  });

  it("initializes from an existing data-theme-preset attribute and avoids duplicate notifications", async () => {
    document.documentElement.dataset.themePreset = "amethyst";

    await act(async () => {
      root.render(createElement(AboutSettingsSection));
    });

    const images = Array.from(container.querySelectorAll("img"));
    expect(images).toHaveLength(2);
    for (const image of images) {
      expect(image.getAttribute("src")).toContain("tungstn-T-amethyst.webp");
    }

    const listener = vi.fn();
    const unsubscribe = subscribeResolvedThemePreset(listener);
    try {
      await act(async () => {
        applyResolvedThemeToDocument(
          resolveTheme({ presetId: "moss", polarity: "dark", useSystemColors: false }),
          document.documentElement,
        );
        await Promise.resolve();
      });
      expect(listener).toHaveBeenCalledTimes(1);
      for (const image of container.querySelectorAll("img")) {
        expect(image.getAttribute("src")).toContain("tungstn-T-moss.webp");
      }

      // Unmounting and clearing data-theme-preset while unsubscribed resets snapshot to default.
      unsubscribe();
      await act(async () => {
        root.unmount();
      });
      delete document.documentElement.dataset.themePreset;
      expect(getResolvedThemePreset()).toBe("default");
    } finally {
      unsubscribe();
    }
  });
});
