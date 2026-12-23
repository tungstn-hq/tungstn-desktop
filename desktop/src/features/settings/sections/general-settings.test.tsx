// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isMachinePreferenceKey,
  preferenceKeys,
  preferenceStorageKey,
} from "@/core/preferences/preference-keys";
import enTranslation from "@/i18n/locales/en/translation.json";
import { useTrustedRemoteGifOriginsStore } from "@/features/timeline";
import { useClientStore } from "@/stores/client-store";
import type { DesktopUpdateApi, DesktopUpdateStatus } from "../../../../electron/desktop-update-types";

const preferenceMocks = vi.hoisted(() => ({
  getPreference: vi.fn<(key: string) => Promise<unknown>>(),
  setPreference: vi.fn<(key: string, value: unknown) => Promise<void>>(),
  clearGifCategoryCache: vi.fn<(clientId?: string) => void>(),
}));

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: preferenceMocks.getPreference,
  setPreference: preferenceMocks.setPreference,
}));

vi.mock("@/features/timeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/timeline")>();
  return {
    ...actual,
    clearGifCategoryCache: (clientId?: string) => {
      preferenceMocks.clearGifCategoryCache(clientId);
      actual.clearGifCategoryCache(clientId);
    },
  };
});

import { GeneralSettingsSection } from "./general-settings";

describe("GeneralSettingsSection", () => {
  let container: HTMLDivElement;
  let root: Root;
  let storedPreferences: Map<string, unknown>;
  let initialActiveClientId: string | null;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    storedPreferences = new Map();
    useTrustedRemoteGifOriginsStore.setState({ originsByAccount: {} });
    initialActiveClientId = useClientStore.getState().activeClientId;
    useClientStore.setState({ activeClientId: "client-1" });

    preferenceMocks.getPreference.mockImplementation(
      async (key: string) => storedPreferences.get(key) ?? null,
    );
    preferenceMocks.setPreference.mockImplementation(
      async (key: string, value: unknown) => {
        storedPreferences.set(key, value);
      },
    );

    const status: DesktopUpdateStatus = { phase: "idle", mode: "automatic" };
    const updates: DesktopUpdateApi = {
      status: async () => status,
      setMode: vi.fn(async () => {}),
      check: vi.fn(async () => {}),
      restart: vi.fn(async () => {}),
      openReleases: vi.fn(async () => {}),
      online: vi.fn(async () => {}),
      onStatus: () => () => {},
    };
    vi.stubGlobal("electronAPI", { updates });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    useTrustedRemoteGifOriginsStore.setState({ originsByAccount: {} });
    useClientStore.setState({ activeClientId: initialActiveClientId });
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function renderSection(): Promise<void> {
    await act(async () => {
      root.render(createElement(GeneralSettingsSection));
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  async function selectOption(trigger: HTMLButtonElement, label: string): Promise<void> {
    await act(async () => {
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find(
      (item) => item.textContent === label,
    );
    expect(option).toBeDefined();
    await act(async () => {
      option?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  it("renders App behavior rows in the expected order with jump-focus target metadata on On startup", async () => {
    await renderSection();

    const settingIds = Array.from(
      container.querySelectorAll<HTMLElement>("[data-setting-id]"),
    ).map((element) => element.dataset.settingId);
    const appBehaviorStart = settingIds.indexOf("setting-general.app-behavior");
    const mediaPreviewStart = settingIds.indexOf("setting-general.media-preview");

    expect(appBehaviorStart).toBeGreaterThan(-1);
    expect(mediaPreviewStart).toBeGreaterThan(appBehaviorStart);

    const appBehaviorRowIds = settingIds.slice(appBehaviorStart + 1, mediaPreviewStart);
    expect(appBehaviorRowIds).toEqual([
      "setting-general.ask-before-deleting",
      "setting-general.autofocus-message-input",
      "setting-general.always-open-space",
      "setting-general.remember-last-room",
      "setting-general.startup-view",
      "setting-general.update-behavior",
    ]);

    const appBehaviorRowTitles = appBehaviorRowIds.map((id) => {
      const element = container.querySelector<HTMLElement>(`[data-setting-id="${id}"]`);
      if (!element) return "";
      const controlLabel = element.querySelector<HTMLLabelElement>("label");
      if (controlLabel) return controlLabel.textContent?.trim() ?? "";
      return element.querySelector(".font-medium")?.textContent?.trim() ?? "";
    });
    expect(appBehaviorRowTitles).toEqual([
      "Ask before deleting messages",
      "Autofocus message input",
      "Always open space",
      "Remember last open room",
      "On startup",
      "Automatic update behavior",
    ]);

    const startupRow = container.querySelector<HTMLElement>(
      '[data-setting-id="setting-general.startup-view"]',
    );
    expect(startupRow).not.toBeNull();
    expect(startupRow?.getAttribute("tabindex")).toBe("-1");
    expect(startupRow?.className).toContain("rounded-lg");
    expect(startupRow?.className).toContain("outline-none");
    expect(startupRow?.className).toContain("transition-[box-shadow]");
    expect(startupRow?.className).toContain("data-[setting-focused=true]:ring-2");
    expect(startupRow?.className).toContain("data-[setting-focused=true]:ring-ring/40");
  });

  it("uses refined startup copy, preserves inbox.title, and persists startupView as an account-scoped preference", async () => {
    expect(preferenceKeys.startupView).toBe("app.startup_view");
    expect(isMachinePreferenceKey(preferenceKeys.startupView)).toBe(false);
    expect(preferenceStorageKey(preferenceKeys.startupView, "client-1")).toBe(
      "accounts.client-1.app.startup_view",
    );
    expect(enTranslation.inbox.title).toBe("Inbox");
    expect(enTranslation.settings.general.startup).toEqual({
      description: "Choose what opens when you start Tungstn.",
      inbox: "Open Inbox",
      label: "On startup",
      previous: "Continue where I left off",
    });

    await renderSection();

    const startupRow = container.querySelector<HTMLElement>(
      '[data-setting-id="setting-general.startup-view"]',
    );
    expect(startupRow?.querySelector('label[for="startup-view"]')?.textContent).toBe("On startup");
    expect(startupRow?.querySelector("#startup-view-description")?.textContent).toBe(
      "Choose what opens when you start Tungstn.",
    );

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-setting-id="setting-general.startup-view"] #startup-view',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain("Continue where I left off");

    await act(async () => {
      trigger?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const optionLabels = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).map(
      (option) => option.textContent,
    );
    expect(optionLabels).toEqual(["Continue where I left off", "Open Inbox"]);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    await selectOption(trigger!, "Open Inbox");
    expect(preferenceMocks.setPreference).toHaveBeenCalledWith(
      "accounts.client-1.app.startup_view",
      "inbox",
    );
    expect(trigger?.textContent).toContain("Open Inbox");

    await selectOption(trigger!, "Continue where I left off");
    expect(preferenceMocks.setPreference).toHaveBeenCalledWith(
      "accounts.client-1.app.startup_view",
      "previous",
    );
    expect(trigger?.textContent).toContain("Continue where I left off");
  });

  it("exposes opt-in third-party link previews honestly, omits dead toggles, and separates media from links", async () => {
    expect(preferenceKeys.urlPreviewInEncryptedChats).toBe("media.url_preview_in_encrypted_chats");
    await renderSection();

    expect(container.querySelector('[data-setting-id="setting-general.inline-image-detection"]')).toBeNull();
    expect(container.querySelector('[data-setting-id="setting-general.unauthenticated-url-preview"]')).toBeNull();

    const linkPreviewRow = container.querySelector<HTMLElement>(
      '[data-setting-id="setting-general.encrypted-url-preview"]',
    );
    expect(linkPreviewRow).not.toBeNull();
    expect(linkPreviewRow?.textContent).toContain("Link previews");
    expect(linkPreviewRow?.textContent).toContain("YouTube, Vimeo, Spotify, SoundCloud, X, and TikTok");
    expect(linkPreviewRow?.textContent).toContain("not your homeserver");
    const toggleSwitch = linkPreviewRow?.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(toggleSwitch?.getAttribute("aria-checked")).toBe("false");

    const privateRow = container.querySelector<HTMLElement>(
      '[data-setting-id="setting-general.preview-private-room-media"]',
    );
    const publicRow = container.querySelector<HTMLElement>(
      '[data-setting-id="setting-general.preview-public-room-media"]',
    );
    expect(privateRow?.textContent).not.toContain("and links");
    expect(publicRow?.textContent).not.toContain("and links");
  });

  it("renders account-scoped auto-load external GIF links toggle defaulting false and manages per-account trusted origins", async () => {
    expect(preferenceKeys.autoLoadRemoteGifLinks).toBe("media.auto_load_remote_gif_links");
    expect(isMachinePreferenceKey(preferenceKeys.autoLoadRemoteGifLinks)).toBe(false);
    expect(preferenceStorageKey(preferenceKeys.autoLoadRemoteGifLinks, "client-1")).toBe(
      "accounts.client-1.media.auto_load_remote_gif_links",
    );

    useTrustedRemoteGifOriginsStore.getState().trustOrigin("client-1", "https://media1.tenor.com");
    useTrustedRemoteGifOriginsStore.getState().trustOrigin("client-1", "https://gifdb.com");
    useTrustedRemoteGifOriginsStore.getState().trustOrigin("client-2", "https://other.example.org");

    await renderSection();

    const gifToggleRow = container.querySelector<HTMLElement>(
      '[data-setting-id="setting-general.auto-load-remote-gif-links"]',
    );
    expect(gifToggleRow).not.toBeNull();
    expect(gifToggleRow?.textContent).toContain("Auto-load external GIF links");
    expect(gifToggleRow?.textContent).toContain("reveals your IP address");
    const gifSwitch = gifToggleRow?.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(gifSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(container.textContent).toContain(
      "Enable Link previews above for external GIF links to appear in the timeline.",
    );

    await act(async () => {
      gifSwitch?.click();
    });
    expect(preferenceMocks.setPreference).toHaveBeenCalledWith(
      "accounts.client-1.media.auto_load_remote_gif_links",
      true,
    );

    const panel = container.querySelector<HTMLElement>('[data-slot="trusted-remote-gif-origins-panel"]');
    expect(panel).not.toBeNull();
    const listedOrigins = Array.from(panel?.querySelectorAll("li span") ?? []).map((el) => el.textContent);
    expect(listedOrigins).toEqual(["https://gifdb.com", "https://media1.tenor.com"]);
    expect(panel?.textContent).not.toContain("https://other.example.org");

    const removeGifdb = panel?.querySelector<HTMLButtonElement>('button[aria-label="Remove https://gifdb.com"]');
    expect(removeGifdb).not.toBeNull();
    await act(async () => {
      removeGifdb?.click();
    });
    expect(useTrustedRemoteGifOriginsStore.getState().originsByAccount["client-1"]).toEqual([
      "https://media1.tenor.com",
    ]);

    const clearAll = Array.from(panel?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
      (button) => button.textContent?.trim() === "Clear all",
    );
    expect(clearAll?.disabled).toBe(false);
    await act(async () => {
      clearAll?.click();
    });
    expect(useTrustedRemoteGifOriginsStore.getState().originsByAccount["client-1"]).toBeUndefined();
    expect(useTrustedRemoteGifOriginsStore.getState().originsByAccount["client-2"]).toEqual([
      "https://other.example.org",
    ]);
    expect(panel?.textContent).toContain("No trusted GIF hosts for this account yet.");

    // Adding a wildcard host and rejecting an over-broad suffix via the manual input form.
    const hostInput = panel?.querySelector<HTMLInputElement>(
      'input[aria-label="Add trusted GIF host or wildcard"]',
    );
    const form = hostInput?.closest("form");
    expect(hostInput).not.toBeNull();
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;

    await act(async () => {
      setNativeValue?.call(hostInput, "*.co.uk");
      hostInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(
      panel?.querySelector('[data-slot="trusted-remote-gif-origins-error"]'),
    ).not.toBeNull();
    expect(useTrustedRemoteGifOriginsStore.getState().originsByAccount["client-1"]).toBeUndefined();

    await act(async () => {
      setNativeValue?.call(hostInput, "*.tenor.com");
      hostInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(
      panel?.querySelector('[data-slot="trusted-remote-gif-origins-error"]'),
    ).toBeNull();
    expect(useTrustedRemoteGifOriginsStore.getState().originsByAccount["client-1"]).toEqual([
      "https://*.tenor.com",
    ]);

    await act(async () => {
      useClientStore.setState({ activeClientId: null });
    });
    expect(
      container.querySelector('[data-slot="trusted-remote-gif-origins-unavailable"]'),
    ).not.toBeNull();
    expect(clearAll?.disabled).toBe(true);
  });

  it("renders account-scoped Matrix OpenID GIF search auth toggle defaulting false and hints when URL is http://", async () => {
    expect(preferenceKeys.gifSearchMatrixAuth).toBe("media.gif_search_matrix_auth");
    expect(isMachinePreferenceKey(preferenceKeys.gifSearchMatrixAuth)).toBe(false);
    expect(preferenceStorageKey(preferenceKeys.gifSearchMatrixAuth, "client-1")).toBe(
      "accounts.client-1.media.gif_search_matrix_auth",
    );

    await renderSection();

    const authRow = container.querySelector<HTMLElement>(
      '[data-setting-id="setting-general.gif-search-matrix-auth"]',
    );
    expect(authRow).not.toBeNull();
    expect(authRow?.textContent).toContain("Authenticate GIF search with Matrix");
    expect(authRow?.textContent).toContain("Matrix OpenID token");
    const toggleSwitch = authRow?.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(toggleSwitch?.getAttribute("aria-checked")).toBe("false");

    await act(async () => {
      toggleSwitch?.click();
    });
    expect(preferenceMocks.setPreference).toHaveBeenCalledWith(
      "accounts.client-1.media.gif_search_matrix_auth",
      true,
    );
    expect(toggleSwitch?.getAttribute("aria-checked")).toBe("true");
    expect(preferenceMocks.clearGifCategoryCache).toHaveBeenCalledWith("client-1");

    preferenceMocks.clearGifCategoryCache.mockClear();
    await act(async () => {
      toggleSwitch?.click();
    });
    expect(preferenceMocks.setPreference).toHaveBeenCalledWith(
      "accounts.client-1.media.gif_search_matrix_auth",
      false,
    );
    expect(preferenceMocks.clearGifCategoryCache).toHaveBeenCalledWith("client-1");

    await act(async () => {
      toggleSwitch?.click();
    });
    preferenceMocks.clearGifCategoryCache.mockClear();

    const urlInput = container.querySelector<HTMLInputElement>('input[type="url"]');
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setNativeValue?.call(urlInput, "http://insecure.example/gif-search");
      urlInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(preferenceMocks.clearGifCategoryCache).toHaveBeenCalledWith("client-1");
    expect(container.textContent).toContain("will not send tokens over http://");
  });
});
