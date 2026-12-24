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
import type { GifSearchAuthStatus } from "@/core/types";
import type { DesktopUpdateApi, DesktopUpdateStatus } from "../../../../electron/desktop-update-types";

const preferenceMocks = vi.hoisted(() => ({
  getPreference: vi.fn<(key: string) => Promise<unknown>>(),
  setPreference: vi.fn<(key: string, value: unknown) => Promise<void>>(),
  clearGifCategoryCache: vi.fn<(clientId?: string) => void>(),
  getGifSearchAuthStatus: vi.fn<(clientId: string) => Promise<GifSearchAuthStatus>>(),
  setGifSearchApiKey: vi.fn<(clientId: string, expectedBaseUrl: string, apiKey: string) => Promise<GifSearchAuthStatus>>(),
  clearGifSearchApiKey: vi.fn<(clientId: string) => Promise<GifSearchAuthStatus>>(),
}));

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: preferenceMocks.getPreference,
  setPreference: preferenceMocks.setPreference,
}));

vi.mock("@/core/bridge/media", () => ({
  getGifSearchAuthStatus: preferenceMocks.getGifSearchAuthStatus,
  setGifSearchApiKey: preferenceMocks.setGifSearchApiKey,
  clearGifSearchApiKey: preferenceMocks.clearGifSearchApiKey,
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
    preferenceMocks.getGifSearchAuthStatus.mockResolvedValue({
      effectiveAuth: "none",
      apiKeyConfigured: false,
      apiKeyBoundBaseUrl: null,
      apiKeyMatchesSavedUrl: false,
    });
    preferenceMocks.setGifSearchApiKey.mockImplementation(
      async (_clientId: string, expectedBaseUrl: string) => ({
        effectiveAuth: "api_key",
        apiKeyConfigured: true,
        apiKeyBoundBaseUrl: expectedBaseUrl,
        apiKeyMatchesSavedUrl: true,
      }),
    );
    preferenceMocks.clearGifSearchApiKey.mockResolvedValue({
      effectiveAuth: "none",
      apiKeyConfigured: false,
      apiKeyBoundBaseUrl: null,
      apiKeyMatchesSavedUrl: false,
    });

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

  it("manages a write-only GIF search API key with URL binding, Matrix precedence, account isolation, stale-fetch cancellation, and inline errors", async () => {
    storedPreferences.set(
      "accounts.client-1.media.gif_search_url",
      "https://API.KLIPY.COM:443/v2/",
    );
    await renderSection();

    const panel = container.querySelector<HTMLElement>('[data-slot="gif-search-api-key-panel"]');
    expect(panel).not.toBeNull();
    expect(preferenceMocks.getGifSearchAuthStatus).toHaveBeenCalledWith("client-1");

    const keyInput = panel?.querySelector<HTMLInputElement>('input[aria-label="GIF search API key"]');
    expect(keyInput).not.toBeNull();
    expect(keyInput?.type).toBe("password");
    expect(keyInput?.getAttribute("autocomplete")).toBe("off");
    expect(keyInput?.getAttribute("spellcheck")).toBe("false");

    const getSaveButton = () => Array.from(panel?.querySelectorAll<HTMLButtonElement>("button") ?? [])
      .find((button) => button.type === "submit");
    const getClearButton = () => Array.from(panel?.querySelectorAll<HTMLButtonElement>("button") ?? [])
      .find((button) => button.textContent?.trim() === "Clear key");
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;

    expect(getSaveButton()?.textContent?.trim()).toBe("Save key");
    expect(getSaveButton()?.disabled).toBe(true);
    expect(getClearButton()?.disabled).toBe(true);

    // Entering a key and saving stores it against canonicalized baseUrl, clears draft, and invalidates category cache.
    await act(async () => {
      setNativeValue?.call(keyInput, "  klipy-secret-value  ");
      keyInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(getSaveButton()?.disabled).toBe(false);

    preferenceMocks.clearGifCategoryCache.mockClear();
    await act(async () => {
      keyInput?.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(preferenceMocks.setGifSearchApiKey).toHaveBeenCalledWith(
      "client-1",
      "https://api.klipy.com/v2",
      "klipy-secret-value",
    );
    expect(preferenceMocks.clearGifCategoryCache).toHaveBeenCalledWith("client-1");
    expect(keyInput?.value).toBe("");
    expect(getSaveButton()?.textContent?.trim()).toBe("Replace key");
    expect(getClearButton()?.disabled).toBe(false);
    expect(panel?.querySelector('[data-slot="gif-search-api-key-status"]')?.textContent).toContain(
      "API key saved for https://api.klipy.com/v2.",
    );

    // Changing URL to a different host surfaces bound-URL mismatch warning.
    preferenceMocks.getGifSearchAuthStatus.mockResolvedValueOnce({
      effectiveAuth: "none",
      apiKeyConfigured: true,
      apiKeyBoundBaseUrl: "https://api.klipy.com/v2",
      apiKeyMatchesSavedUrl: false,
    });
    const urlInput = container.querySelector<HTMLInputElement>('input[type="url"]');
    await act(async () => {
      setNativeValue?.call(urlInput, "https://other-gif.example/v2");
      urlInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(panel?.querySelector('[data-slot="gif-search-api-key-status"]')?.textContent).toContain(
      "bound to https://api.klipy.com/v2",
    );

    // Enabling Matrix auth disables Save key, shows precedence notice, but keeps Clear key enabled.
    preferenceMocks.getGifSearchAuthStatus.mockResolvedValueOnce({
      effectiveAuth: "matrix_openid",
      apiKeyConfigured: true,
      apiKeyBoundBaseUrl: "https://api.klipy.com/v2",
      apiKeyMatchesSavedUrl: false,
    });
    const authSwitch = container.querySelector<HTMLButtonElement>(
      '[data-setting-id="setting-general.gif-search-matrix-auth"] [role="switch"]',
    );
    await act(async () => {
      authSwitch?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      setNativeValue?.call(keyInput, "unsaved-draft-key");
      keyInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(getSaveButton()?.disabled).toBe(true);
    expect(getClearButton()?.disabled).toBe(false);
    expect(panel?.querySelector('[data-slot="gif-search-api-key-status"]')?.textContent).toContain(
      "Matrix authentication takes precedence",
    );
    expect(panel?.querySelector('[data-slot="gif-search-api-key-status"]')?.textContent).toContain(
      "inactive while Matrix authentication is enabled",
    );

    // Clicking Clear key while Matrix auth is ON works, clears draft, updates status, and clears category cache.
    preferenceMocks.clearGifCategoryCache.mockClear();
    preferenceMocks.clearGifSearchApiKey.mockResolvedValueOnce({
      effectiveAuth: "matrix_openid",
      apiKeyConfigured: false,
      apiKeyBoundBaseUrl: null,
      apiKeyMatchesSavedUrl: false,
    });
    await act(async () => {
      getClearButton()?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(preferenceMocks.clearGifSearchApiKey).toHaveBeenCalledWith("client-1");
    expect(preferenceMocks.clearGifCategoryCache).toHaveBeenCalledWith("client-1");
    expect(keyInput?.value).toBe("");
    expect(getClearButton()?.disabled).toBe(true);

    // Turn Matrix auth back off and verify inline error when save rejects.
    preferenceMocks.getGifSearchAuthStatus.mockResolvedValueOnce({
      effectiveAuth: "none",
      apiKeyConfigured: false,
      apiKeyBoundBaseUrl: null,
      apiKeyMatchesSavedUrl: false,
    });
    await act(async () => {
      authSwitch?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    preferenceMocks.setGifSearchApiKey.mockRejectedValueOnce(new Error("Invalid API key."));
    await act(async () => {
      setNativeValue?.call(keyInput, "bad-key");
      keyInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      keyInput?.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(panel?.querySelector('[data-slot="gif-search-api-key-error"]')?.textContent).toBe(
      "Invalid API key.",
    );

    // Switching accounts immediately clears the unsaved draft and ignores stale in-flight status responses.
    let resolveStaleClient2!: (status: GifSearchAuthStatus) => void;
    preferenceMocks.getGifSearchAuthStatus
      .mockImplementationOnce(() => new Promise<GifSearchAuthStatus>((resolve) => {
        resolveStaleClient2 = resolve;
      }))
      .mockResolvedValueOnce({
        effectiveAuth: "api_key",
        apiKeyConfigured: true,
        apiKeyBoundBaseUrl: "https://client3.example/v2",
        apiKeyMatchesSavedUrl: true,
      });

    await act(async () => {
      useClientStore.setState({ activeClientId: "client-2" });
    });
    expect(keyInput?.value).toBe("");

    await act(async () => {
      useClientStore.setState({ activeClientId: "client-3" });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(panel?.querySelector('[data-slot="gif-search-api-key-status"]')?.textContent).toContain(
      "API key saved for https://client3.example/v2.",
    );

    // Resolving client-2's stale promise must not overwrite client-3's status.
    await act(async () => {
      resolveStaleClient2({
        effectiveAuth: "none",
        apiKeyConfigured: false,
        apiKeyBoundBaseUrl: null,
        apiKeyMatchesSavedUrl: false,
      });
      await Promise.resolve();
    });
    expect(panel?.querySelector('[data-slot="gif-search-api-key-status"]')?.textContent).toContain(
      "API key saved for https://client3.example/v2.",
    );

    // Signed-out state disables save and clear.
    await act(async () => {
      useClientStore.setState({ activeClientId: null });
    });
    expect(getSaveButton()?.disabled).toBe(true);
    expect(getClearButton()?.disabled).toBe(true);
    expect(panel?.querySelector('[data-slot="gif-search-api-key-status"]')?.textContent).toContain(
      "Sign in to manage a GIF search API key.",
    );
  });

  it("resets busy state and ignores stale responses when switching accounts during an in-flight API key save", async () => {
    storedPreferences.set(
      "accounts.client-1.media.gif_search_url",
      "https://api.klipy.com/v2",
    );
    storedPreferences.set(
      "accounts.client-2.media.gif_search_url",
      "https://api.klipy.com/v2",
    );
    await renderSection();

    const panel = container.querySelector<HTMLElement>('[data-slot="gif-search-api-key-panel"]');
    const keyInput = panel?.querySelector<HTMLInputElement>('input[aria-label="GIF search API key"]');
    const getSaveButton = () => Array.from(panel?.querySelectorAll<HTMLButtonElement>("button") ?? [])
      .find((button) => button.type === "submit");
    const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;

    let resolveSlowSave!: (status: GifSearchAuthStatus) => void;
    preferenceMocks.setGifSearchApiKey.mockImplementationOnce(
      () => new Promise<GifSearchAuthStatus>((resolve) => {
        resolveSlowSave = resolve;
      }),
    );

    await act(async () => {
      setNativeValue?.call(keyInput, "client-1-key");
      keyInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      keyInput?.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(keyInput?.disabled).toBe(true);
    expect(getSaveButton()?.disabled).toBe(true);

    // Switching to client-2 while client-1's save is still pending immediately clears busy state.
    preferenceMocks.getGifSearchAuthStatus.mockResolvedValueOnce({
      effectiveAuth: "none",
      apiKeyConfigured: false,
      apiKeyBoundBaseUrl: null,
      apiKeyMatchesSavedUrl: false,
    });
    await act(async () => {
      useClientStore.setState({ activeClientId: "client-2" });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(keyInput?.disabled).toBe(false);
    expect(keyInput?.value).toBe("");

    await act(async () => {
      setNativeValue?.call(keyInput, "client-2-key");
      keyInput?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(getSaveButton()?.disabled).toBe(false);

    // Late resolution of client-1's save must not overwrite client-2's status or clear client-2's draft.
    await act(async () => {
      resolveSlowSave({
        effectiveAuth: "api_key",
        apiKeyConfigured: true,
        apiKeyBoundBaseUrl: "https://api.klipy.com/v2",
        apiKeyMatchesSavedUrl: true,
      });
      await Promise.resolve();
    });
    expect(keyInput?.disabled).toBe(false);
    expect(keyInput?.value).toBe("client-2-key");
    expect(panel?.querySelector('[data-slot="gif-search-api-key-status"]')).toBeNull();
  });
});
