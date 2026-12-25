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
import type { GifSearchAuthMode, GifSearchAuthStatus } from "@/core/types";
import type { DesktopUpdateApi, DesktopUpdateStatus } from "../../../../electron/desktop-update-types";

const preferenceMocks = vi.hoisted(() => ({
  getPreference: vi.fn<(key: string) => Promise<unknown>>(),
  setPreference: vi.fn<(key: string, value: unknown) => Promise<void>>(),
  clearGifCategoryCache: vi.fn<(clientId?: string) => void>(),
  getGifSearchAuthStatus: vi.fn<(clientId: string) => Promise<GifSearchAuthStatus>>(),
  setGifSearchApiKey: vi.fn<(clientId: string, expectedBaseUrl: string, apiKey: string) => Promise<GifSearchAuthStatus>>(),
  clearGifSearchApiKey: vi.fn<(clientId: string) => Promise<GifSearchAuthStatus>>(),
  setGifSearchAuthMode: vi.fn<(clientId: string, mode: GifSearchAuthMode) => Promise<GifSearchAuthStatus>>(),
  toastSuccess: vi.fn<(message: string) => void>(),
  toastError: vi.fn<(message: string) => void>(),
}));

vi.mock("sonner", () => ({
  toast: {
    success: preferenceMocks.toastSuccess,
    error: preferenceMocks.toastError,
  },
}));

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: preferenceMocks.getPreference,
  setPreference: preferenceMocks.setPreference,
}));

vi.mock("@/core/bridge/media", () => ({
  getGifSearchAuthStatus: preferenceMocks.getGifSearchAuthStatus,
  setGifSearchApiKey: preferenceMocks.setGifSearchApiKey,
  clearGifSearchApiKey: preferenceMocks.clearGifSearchApiKey,
  setGifSearchAuthMode: preferenceMocks.setGifSearchAuthMode,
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

function makeAuthStatus(
  overrides: Partial<GifSearchAuthStatus> = {},
): GifSearchAuthStatus {
  return {
    configuredMode: "none",
    effectiveAuth: "none",
    apiKeyConfigured: false,
    apiKeyBoundBaseUrl: null,
    apiKeyMatchesSavedUrl: false,
    ...overrides,
  };
}

function setNativeInputValue(input: HTMLInputElement | null | undefined, value: string): void {
  if (!input) return;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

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
    preferenceMocks.getGifSearchAuthStatus.mockResolvedValue(makeAuthStatus());
    preferenceMocks.setGifSearchApiKey.mockImplementation(
      async (_clientId: string, expectedBaseUrl: string) => makeAuthStatus({
        configuredMode: "api_key",
        effectiveAuth: "api_key",
        apiKeyConfigured: true,
        apiKeyBoundBaseUrl: expectedBaseUrl,
        apiKeyMatchesSavedUrl: true,
      }),
    );
    preferenceMocks.clearGifSearchApiKey.mockResolvedValue(makeAuthStatus());
    preferenceMocks.setGifSearchAuthMode.mockImplementation(
      async (_clientId: string, mode: GifSearchAuthMode) => makeAuthStatus({
        configuredMode: mode,
        effectiveAuth: mode,
      }),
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

  function getAuthPanel(): HTMLElement | null {
    return container.querySelector<HTMLElement>('[data-slot="gif-search-auth-panel"]');
  }

  function getAuthBadge(): HTMLElement | null {
    return container.querySelector<HTMLElement>('[data-slot="gif-search-auth-badge"]');
  }

  function getModeRadio(label: "None" | "API key" | "Matrix"): HTMLButtonElement | undefined {
    const panel = getAuthPanel();
    return Array.from(panel?.querySelectorAll<HTMLButtonElement>('[role="radio"]') ?? [])
      .find((button) => button.textContent?.trim() === label);
  }

  function getPanelButton(label: string): HTMLButtonElement | undefined {
    const panel = getAuthPanel();
    return Array.from(panel?.querySelectorAll<HTMLButtonElement>("button") ?? [])
      .find((button) => button.textContent?.trim() === label);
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

    const hostInput = panel?.querySelector<HTMLInputElement>(
      'input[aria-label="Add trusted GIF host or wildcard"]',
    );
    const form = hostInput?.closest("form");
    expect(hostInput).not.toBeNull();

    await act(async () => {
      setNativeInputValue(hostInput, "*.co.uk");
    });
    await act(async () => {
      form?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(
      panel?.querySelector('[data-slot="trusted-remote-gif-origins-error"]'),
    ).not.toBeNull();
    expect(useTrustedRemoteGifOriginsStore.getState().originsByAccount["client-1"]).toBeUndefined();

    await act(async () => {
      setNativeInputValue(hostInput, "*.tenor.com");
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

  it("renders a unified 3-way GIF Search Authentication radiogroup with no standalone Matrix toggle, Checking state, and retryable load error", async () => {
    expect(preferenceKeys.gifSearchAuthMode).toBe("media.gif_search_auth_mode");
    expect(isMachinePreferenceKey(preferenceKeys.gifSearchAuthMode)).toBe(false);
    expect(preferenceStorageKey(preferenceKeys.gifSearchAuthMode, "client-1")).toBe(
      "accounts.client-1.media.gif_search_auth_mode",
    );

    let rejectInitialLoad!: (error: Error) => void;
    preferenceMocks.getGifSearchAuthStatus.mockImplementationOnce(
      () => new Promise<GifSearchAuthStatus>((_resolve, reject) => {
        rejectInitialLoad = reject;
      }),
    );

    await act(async () => {
      root.render(createElement(GeneralSettingsSection));
    });

    // No separate Matrix toggle row exists.
    expect(container.querySelector('[data-setting-id="setting-general.gif-search-matrix-auth"]')).toBeNull();

    const panel = getAuthPanel();
    expect(panel?.tagName).toBe("FIELDSET");
    expect(panel?.dataset.settingId).toBe("setting-general.gif-search-auth");
    expect(panel?.getAttribute("tabindex")).toBe("-1");
    expect(panel?.firstElementChild?.tagName).toBe("LEGEND");
    expect(panel?.querySelector('[role="radiogroup"]')).not.toBeNull();

    // Initial load shows Checking… badge and disables mode radios until resolved.
    expect(getAuthBadge()?.textContent).toContain("Checking…");
    expect(getModeRadio("None")?.disabled).toBe(true);
    expect(getModeRadio("API key")?.disabled).toBe(true);
    expect(getModeRadio("Matrix")?.disabled).toBe(true);

    // Load failure renders Unavailable badge + retryable error StatusPanel (never an empty form).
    await act(async () => {
      rejectInitialLoad(new Error("Credential vault unavailable"));
      await Promise.resolve();
    });

    expect(getAuthBadge()?.textContent?.trim()).toBe("Unavailable");
    const errorPanel = panel?.querySelector<HTMLElement>('[data-slot="gif-search-auth-load-error"]');
    expect(errorPanel?.getAttribute("role")).toBe("alert");
    expect(errorPanel?.textContent).toContain("Credential vault unavailable");
    expect(panel?.querySelector('input[aria-label="GIF search API key"]')).toBeNull();

    // Clicking Retry recovers cleanly.
    preferenceMocks.getGifSearchAuthStatus.mockResolvedValueOnce(makeAuthStatus());
    const retryButton = getPanelButton("Retry");
    expect(retryButton).toBeDefined();
    await act(async () => {
      retryButton?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(preferenceMocks.getGifSearchAuthStatus).toHaveBeenCalledTimes(2);
    expect(getAuthBadge()?.textContent?.trim()).toBe("No auth");
    expect(getModeRadio("None")?.getAttribute("aria-checked")).toBe("true");
    expect(getModeRadio("API key")?.disabled).toBe(false);
    expect(getModeRadio("Matrix")?.disabled).toBe(false);
  });

  it("saves an API key into a read-only configured credential card, supports inline replace with draft-only toggle and Escape cancel, and handles URL mismatch and Clear key", async () => {
    storedPreferences.set(
      "accounts.client-1.media.gif_search_url",
      "https://API.KLIPY.COM:443/v2/",
    );
    await renderSection();

    // Select API key mode when unconfigured: Not set badge, form visible, Clear key hidden.
    await act(async () => {
      getModeRadio("API key")?.click();
    });

    expect(getAuthBadge()?.textContent?.trim()).toBe("Not set");
    expect(getPanelButton("Clear key")).toBeUndefined();

    const getKeyInput = () =>
      getAuthPanel()?.querySelector<HTMLInputElement>('input[aria-label="GIF search API key"]') ?? null;
    const keyInput = getKeyInput();
    expect(keyInput).not.toBeNull();
    expect(keyInput?.type).toBe("password");
    expect(keyInput?.getAttribute("autocomplete")).toBe("off");
    expect(keyInput?.getAttribute("spellcheck")).toBe("false");
    expect(getPanelButton("Save key")?.disabled).toBe(true);

    // Typing a draft shows Unsaved badge and supports draft-only visibility toggle.
    await act(async () => {
      setNativeInputValue(keyInput, "  klipy-secret-value  ");
    });
    expect(getAuthBadge()?.textContent?.trim()).toBe("Unsaved");
    expect(getPanelButton("Save key")?.disabled).toBe(false);

    const showButton = getAuthPanel()?.querySelector<HTMLButtonElement>('button[aria-label="Show API key"]');
    expect(showButton).not.toBeNull();
    await act(async () => {
      showButton?.click();
    });
    expect(keyInput?.type).toBe("text");
    expect(getAuthPanel()?.querySelector<HTMLButtonElement>('button[aria-label="Hide API key"]')).not.toBeNull();

    // Submitting saves key against canonical URL, clears cache, fires toast & polite status, and replaces form with read-only card.
    preferenceMocks.clearGifCategoryCache.mockClear();
    preferenceMocks.toastSuccess.mockClear();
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
    expect(preferenceMocks.toastSuccess).toHaveBeenCalledWith(
      "API key saved for https://api.klipy.com/v2.",
    );
    const confirmation = getAuthPanel()?.querySelector<HTMLElement>('[data-slot="gif-search-auth-confirmation"]');
    expect(confirmation?.getAttribute("role")).toBe("status");
    expect(confirmation?.textContent).toBe("API key saved for https://api.klipy.com/v2.");

    // Resting configured state: green Saved badge + read-only credential card, NO password input, zero secret in DOM.
    expect(getAuthBadge()?.textContent?.trim()).toBe("Saved");
    expect(getKeyInput()).toBeNull();
    const card = getAuthPanel()?.querySelector<HTMLElement>('[data-slot="gif-search-configured-key-card"]');
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain("API key saved");
    expect(card?.textContent).toContain("Write-only · Bound to");
    expect(card?.textContent).toContain("https://api.klipy.com/v2");
    expect(card?.querySelector('[aria-hidden="true"].tracking-widest')?.textContent).toBe("••••••••••••");
    expect(container.innerHTML).not.toContain("klipy-secret-value");
    expect(getPanelButton("Replace key")?.disabled).toBe(false);
    expect(getPanelButton("Clear key")?.disabled).toBe(false);

    // Inline Replace Mode -> Escape cancels without IPC and restores read-only card.
    await act(async () => {
      getPanelButton("Replace key")?.click();
    });
    const replaceInput = getKeyInput();
    expect(replaceInput).not.toBeNull();
    expect(replaceInput?.type).toBe("password");
    expect(getPanelButton("Save new key")).toBeDefined();
    expect(getPanelButton("Cancel")).toBeDefined();

    await act(async () => {
      setNativeInputValue(replaceInput, "abandoned-replacement-key");
    });
    preferenceMocks.setGifSearchApiKey.mockClear();
    await act(async () => {
      replaceInput?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(preferenceMocks.setGifSearchApiKey).not.toHaveBeenCalled();
    expect(getKeyInput()).toBeNull();
    expect(getAuthPanel()?.querySelector('[data-slot="gif-search-configured-key-card"]')).not.toBeNull();
    expect(container.innerHTML).not.toContain("abandoned-replacement-key");

    // Inline Replace Mode -> Save new key updates key and announces update.
    await act(async () => {
      getPanelButton("Replace key")?.click();
    });
    const replaceInput2 = getKeyInput();
    await act(async () => {
      setNativeInputValue(replaceInput2, "klipy-rotated-key");
    });
    preferenceMocks.toastSuccess.mockClear();
    await act(async () => {
      replaceInput2?.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(preferenceMocks.setGifSearchApiKey).toHaveBeenCalledWith(
      "client-1",
      "https://api.klipy.com/v2",
      "klipy-rotated-key",
    );
    expect(preferenceMocks.toastSuccess).toHaveBeenCalledWith("API key updated.");
    expect(getKeyInput()).toBeNull();
    expect(container.innerHTML).not.toContain("klipy-rotated-key");

    // Changing URL to a different host surfaces URL mismatch badge + warning StatusPanel.
    preferenceMocks.getGifSearchAuthStatus.mockResolvedValueOnce(makeAuthStatus({
      configuredMode: "api_key",
      effectiveAuth: "none",
      apiKeyConfigured: true,
      apiKeyBoundBaseUrl: "https://api.klipy.com/v2",
      apiKeyMatchesSavedUrl: false,
    }));
    const urlInput = container.querySelector<HTMLInputElement>('input[type="url"]');
    await act(async () => {
      setNativeInputValue(urlInput, "https://other-gif.example/v2");
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(getAuthBadge()?.textContent?.trim()).toBe("URL mismatch");
    const mismatchPanel = getAuthPanel()?.querySelector<HTMLElement>('[data-slot="gif-search-url-mismatch-panel"]');
    expect(mismatchPanel).not.toBeNull();
    expect(mismatchPanel?.textContent).toContain("https://api.klipy.com/v2");
    expect(getPanelButton("Replace key")?.disabled).toBe(false);
    expect(getPanelButton("Clear key")?.disabled).toBe(false);

    // Clearing the key calls clearGifSearchApiKey, busts cache, announces confirmation, and resets to None.
    preferenceMocks.clearGifCategoryCache.mockClear();
    preferenceMocks.toastSuccess.mockClear();
    preferenceMocks.clearGifSearchApiKey.mockResolvedValueOnce(makeAuthStatus());
    await act(async () => {
      getPanelButton("Clear key")?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(preferenceMocks.clearGifSearchApiKey).toHaveBeenCalledWith("client-1");
    expect(preferenceMocks.clearGifCategoryCache).toHaveBeenCalledWith("client-1");
    expect(preferenceMocks.toastSuccess).toHaveBeenCalledWith("API key cleared.");
    expect(getAuthBadge()?.textContent?.trim()).toBe("No auth");
    expect(getModeRadio("None")?.getAttribute("aria-checked")).toBe("true");
  });

  it("requires inline confirmation before switching away from a saved API key, supports commit-on-save from Matrix to API key, and surfaces legacy dual-configured cleanup", async () => {
    storedPreferences.set(
      "accounts.client-1.media.gif_search_url",
      "https://api.klipy.com/v2",
    );
    preferenceMocks.getGifSearchAuthStatus.mockResolvedValue(makeAuthStatus({
      configuredMode: "api_key",
      effectiveAuth: "api_key",
      apiKeyConfigured: true,
      apiKeyBoundBaseUrl: "https://api.klipy.com/v2",
      apiKeyMatchesSavedUrl: true,
    }));
    await renderSection();

    // Selecting Matrix while an API key is saved opens inline warning confirmation without mutating backend.
    await act(async () => {
      getModeRadio("Matrix")?.click();
    });
    expect(preferenceMocks.setGifSearchAuthMode).not.toHaveBeenCalled();
    const confirmBanner = getAuthPanel()?.querySelector<HTMLElement>('[data-slot="gif-search-auth-confirm-banner"]');
    expect(confirmBanner).not.toBeNull();
    expect(confirmBanner?.textContent).toContain("https://api.klipy.com/v2");
    expect(getPanelButton("Switch to Matrix & remove key")).toBeDefined();

    // Cancelling leaves saved key untouched and restores configured card.
    await act(async () => {
      getPanelButton("Cancel")?.click();
    });
    expect(preferenceMocks.setGifSearchAuthMode).not.toHaveBeenCalled();
    expect(getAuthPanel()?.querySelector('[data-slot="gif-search-configured-key-card"]')).not.toBeNull();

    // Selecting None and pressing Escape also cancels cleanly.
    await act(async () => {
      getModeRadio("None")?.click();
    });
    expect(getPanelButton("Remove key & disable auth")).toBeDefined();
    await act(async () => {
      getAuthPanel()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(preferenceMocks.setGifSearchAuthMode).not.toHaveBeenCalled();
    expect(getAuthPanel()?.querySelector('[data-slot="gif-search-configured-key-card"]')).not.toBeNull();

    // Confirming switch to Matrix calls setGifSearchAuthMode("client-1", "matrix_openid") and removes key.
    preferenceMocks.clearGifCategoryCache.mockClear();
    preferenceMocks.toastSuccess.mockClear();
    await act(async () => {
      getModeRadio("Matrix")?.click();
    });
    await act(async () => {
      getPanelButton("Switch to Matrix & remove key")?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(preferenceMocks.setGifSearchAuthMode).toHaveBeenCalledWith("client-1", "matrix_openid");
    expect(preferenceMocks.clearGifCategoryCache).toHaveBeenCalledWith("client-1");
    expect(preferenceMocks.toastSuccess).toHaveBeenCalledWith(
      "Switched to Matrix authentication and removed saved API key.",
    );
    expect(getAuthBadge()?.textContent?.trim()).toBe("Matrix active");

    // Commit-on-save: clicking API key while Matrix is active keeps Matrix active until valid key is saved.
    preferenceMocks.setGifSearchAuthMode.mockClear();
    await act(async () => {
      getModeRadio("API key")?.click();
    });
    expect(preferenceMocks.setGifSearchAuthMode).not.toHaveBeenCalled();
    expect(getAuthBadge()?.textContent?.trim()).toBe("Matrix active");
    expect(getAuthPanel()?.textContent).toContain("Matrix authentication stays active until you save an API key.");

    // Cancelling commit-on-save returns cleanly to Matrix with zero IPC calls.
    await act(async () => {
      getPanelButton("Cancel")?.click();
    });
    expect(preferenceMocks.setGifSearchAuthMode).not.toHaveBeenCalled();
    expect(getModeRadio("Matrix")?.getAttribute("aria-checked")).toBe("true");

    // Re-selecting API key and saving switches atomically to API key.
    await act(async () => {
      getModeRadio("API key")?.click();
    });
    const keyInput = getAuthPanel()?.querySelector<HTMLInputElement>('input[aria-label="GIF search API key"]') ?? null;
    await act(async () => {
      setNativeInputValue(keyInput, "new-klipy-key");
    });
    await act(async () => {
      keyInput?.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(getAuthBadge()?.textContent?.trim()).toBe("Saved");
    expect(getAuthPanel()?.querySelector('[data-slot="gif-search-configured-key-card"]')).not.toBeNull();

    // Legacy dual-configured status in Matrix mode renders Remove unused key banner + HTTPS required warning on http://.
    preferenceMocks.getGifSearchAuthStatus.mockResolvedValue(makeAuthStatus({
      configuredMode: "matrix_openid",
      effectiveAuth: "matrix_openid",
      apiKeyConfigured: true,
      apiKeyBoundBaseUrl: "https://legacy.example/v2",
      apiKeyMatchesSavedUrl: false,
    }));
    const urlInput = container.querySelector<HTMLInputElement>('input[type="url"]');
    await act(async () => {
      setNativeInputValue(urlInput, "http://insecure.example/gif-search");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(getAuthBadge()?.textContent?.trim()).toBe("HTTPS required");
    expect(getAuthPanel()?.querySelector('[data-slot="gif-search-matrix-https-warning"]')?.textContent).toContain(
      "will not send tokens over http://",
    );
    const legacyBanner = getAuthPanel()?.querySelector<HTMLElement>('[data-slot="gif-search-legacy-key-banner"]');
    expect(legacyBanner).not.toBeNull();
    expect(legacyBanner?.textContent).toContain("https://legacy.example/v2");

    preferenceMocks.clearGifSearchApiKey.mockResolvedValueOnce(makeAuthStatus({
      configuredMode: "matrix_openid",
      effectiveAuth: "matrix_openid",
      apiKeyConfigured: false,
      apiKeyBoundBaseUrl: null,
      apiKeyMatchesSavedUrl: false,
    }));
    await act(async () => {
      getPanelButton("Remove unused key")?.click();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(preferenceMocks.clearGifSearchApiKey).toHaveBeenCalledWith("client-1");
    expect(preferenceMocks.toastSuccess).toHaveBeenCalledWith("Unused API key removed.");
    expect(getAuthPanel()?.querySelector('[data-slot="gif-search-legacy-key-banner"]')).toBeNull();
  });

  it("disables URL and authentication controls with a hint when the master GIF search toggle is off", async () => {
    storedPreferences.set("accounts.client-1.media.gif_search_url", "https://api.klipy.com/v2");
    await renderSection();

    const gifSearchRow = container.querySelector<HTMLElement>(
      '[data-setting-id="setting-general.gif-search"]',
    );
    const gifSearchSwitch = gifSearchRow?.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(gifSearchSwitch?.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      gifSearchSwitch?.click();
    });
    expect(gifSearchSwitch?.getAttribute("aria-checked")).toBe("false");
    expect(container.querySelector('[data-slot="gif-search-disabled-hint"]')?.textContent).toContain(
      "Enable GIF search above to configure an endpoint and authentication.",
    );

    const urlInput = container.querySelector<HTMLInputElement>('input[type="url"]');
    expect(urlInput?.disabled).toBe(true);
    expect(getModeRadio("None")?.disabled).toBe(true);
    expect(getModeRadio("API key")?.disabled).toBe(true);
    expect(getModeRadio("Matrix")?.disabled).toBe(true);
  });

  it("surfaces inline save errors, handles signed-out state, and cancels drafts and stale responses on account switch", async () => {
    storedPreferences.set("accounts.client-1.media.gif_search_url", "https://api.klipy.com/v2");
    storedPreferences.set("accounts.client-2.media.gif_search_url", "https://api.klipy.com/v2");
    await renderSection();

    await act(async () => {
      getModeRadio("API key")?.click();
    });

    // Save rejection displays accessible role="alert" error.
    preferenceMocks.setGifSearchApiKey.mockRejectedValueOnce(new Error("Invalid API key."));
    const keyInput = getAuthPanel()?.querySelector<HTMLInputElement>('input[aria-label="GIF search API key"]') ?? null;
    await act(async () => {
      setNativeInputValue(keyInput, "bad-key");
    });
    await act(async () => {
      keyInput?.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    const errorEl = getAuthPanel()?.querySelector<HTMLElement>('[data-slot="gif-search-auth-error"]');
    expect(errorEl?.getAttribute("role")).toBe("alert");
    expect(errorEl?.textContent).toBe("Invalid API key.");

    // Switching accounts during an in-flight save resets busy state, wipes drafts, and ignores stale save/status responses.
    let resolveSlowSave!: (status: GifSearchAuthStatus) => void;
    preferenceMocks.setGifSearchApiKey.mockImplementationOnce(
      () => new Promise<GifSearchAuthStatus>((resolve) => {
        resolveSlowSave = resolve;
      }),
    );

    await act(async () => {
      setNativeInputValue(keyInput, "client-1-key");
    });
    await act(async () => {
      keyInput?.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(keyInput?.disabled).toBe(true);

    let resolveStaleClient2!: (status: GifSearchAuthStatus) => void;
    const staleClient2Promise = new Promise<GifSearchAuthStatus>((resolve) => {
      resolveStaleClient2 = resolve;
    });
    preferenceMocks.getGifSearchAuthStatus.mockImplementation(async (requestedClientId: string) => {
      if (requestedClientId === "client-2") {
        return staleClient2Promise;
      }
      if (requestedClientId === "client-3") {
        return makeAuthStatus({
          configuredMode: "api_key",
          effectiveAuth: "api_key",
          apiKeyConfigured: true,
          apiKeyBoundBaseUrl: "https://client3.example/v2",
          apiKeyMatchesSavedUrl: true,
        });
      }
      return makeAuthStatus();
    });

    await act(async () => {
      useClientStore.setState({ activeClientId: "client-2" });
    });
    await act(async () => {
      useClientStore.setState({ activeClientId: "client-3" });
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(getAuthBadge()?.textContent?.trim()).toBe("Saved");
    expect(getAuthPanel()?.textContent).toContain("https://client3.example/v2");

    // Late resolutions from client-1 and client-2 must not overwrite client-3.
    await act(async () => {
      resolveSlowSave(makeAuthStatus({
        configuredMode: "api_key",
        effectiveAuth: "api_key",
        apiKeyConfigured: true,
        apiKeyBoundBaseUrl: "https://client1.example/v2",
        apiKeyMatchesSavedUrl: true,
      }));
      resolveStaleClient2(makeAuthStatus());
      await Promise.resolve();
    });
    expect(getAuthBadge()?.textContent?.trim()).toBe("Saved");
    expect(getAuthPanel()?.textContent).toContain("https://client3.example/v2");

    // Signed-out state disables API key and Matrix radios and displays sign-in hint.
    await act(async () => {
      useClientStore.setState({ activeClientId: null });
    });
    expect(getModeRadio("API key")?.disabled).toBe(true);
    expect(getModeRadio("Matrix")?.disabled).toBe(true);
    expect(getAuthPanel()?.querySelector('[data-slot="gif-search-auth-signed-out"]')?.textContent).toContain(
      "Sign in to configure GIF search authentication.",
    );
  });

  it("clears stale auth status immediately on account switch while preserving zero-flicker reloads on same-account URL edits", async () => {
    storedPreferences.set("accounts.client-1.media.gif_search_url", "https://account1.example/v2");
    let resolveClient2Status!: (status: GifSearchAuthStatus) => void;
    const client2StatusPromise = new Promise<GifSearchAuthStatus>((resolve) => {
      resolveClient2Status = resolve;
    });
    let resolveUrlReload!: (status: GifSearchAuthStatus) => void;
    let urlReloadPending = false;

    preferenceMocks.getGifSearchAuthStatus.mockImplementation(async (requestedClientId: string) => {
      if (requestedClientId === "client-2") {
        return client2StatusPromise;
      }
      if (urlReloadPending) {
        return new Promise<GifSearchAuthStatus>((resolve) => {
          resolveUrlReload = resolve;
        });
      }
      return makeAuthStatus({
        configuredMode: "api_key",
        effectiveAuth: "api_key",
        apiKeyConfigured: true,
        apiKeyBoundBaseUrl: "https://account1.example/v2",
        apiKeyMatchesSavedUrl: true,
      });
    });

    await renderSection();
    expect(getAuthBadge()?.textContent?.trim()).toBe("Saved");
    expect(getAuthPanel()?.textContent).toContain("https://account1.example/v2");

    // Same-account URL edit must NOT flicker back to Checking… while reloading status.
    urlReloadPending = true;
    const urlInput = container.querySelector<HTMLInputElement>('input[type="url"]');
    await act(async () => {
      setNativeInputValue(urlInput, "https://account1-updated.example/v2");
    });
    expect(getAuthBadge()?.textContent?.trim()).not.toContain("Checking…");
    expect(getAuthPanel()?.querySelector('[data-slot="gif-search-auth-loading"]')).toBeNull();
    await act(async () => {
      resolveUrlReload(makeAuthStatus({
        configuredMode: "api_key",
        effectiveAuth: "api_key",
        apiKeyConfigured: true,
        apiKeyBoundBaseUrl: "https://account1.example/v2",
        apiKeyMatchesSavedUrl: false,
      }));
      await Promise.resolve();
    });
    expect(getAuthBadge()?.textContent?.trim()).toBe("URL mismatch");

    // Switching accounts MUST immediately clear stale status, show Checking…, hide old boundUrl, and disable radios/actions.
    await act(async () => {
      useClientStore.setState({ activeClientId: "client-2" });
    });
    expect(getAuthBadge()?.textContent).toContain("Checking…");
    expect(getModeRadio("None")?.disabled).toBe(true);
    expect(getModeRadio("API key")?.disabled).toBe(true);
    expect(getModeRadio("Matrix")?.disabled).toBe(true);
    expect(getAuthPanel()?.querySelector('[data-slot="gif-search-configured-key-card"]')).toBeNull();
    expect(getAuthPanel()?.querySelector('[data-slot="gif-search-url-mismatch-panel"]')).toBeNull();
    expect(getPanelButton("Replace key")).toBeUndefined();
    expect(getPanelButton("Clear key")).toBeUndefined();
    expect(getAuthPanel()?.textContent).not.toContain("https://account1.example/v2");

    // Resolving client-2 status restores active controls for the new account.
    await act(async () => {
      resolveClient2Status(makeAuthStatus());
      await Promise.resolve();
    });
    expect(getAuthBadge()?.textContent?.trim()).toBe("No auth");
    expect(getModeRadio("None")?.disabled).toBe(false);
    expect(getModeRadio("API key")?.disabled).toBe(false);
    expect(getModeRadio("Matrix")?.disabled).toBe(false);
  });

  it("keeps focus inside the radio group when selecting API key via keyboard while still focusing the input on Replace key", async () => {
    storedPreferences.set("accounts.client-1.media.gif_search_url", "https://api.klipy.com/v2");
    const rafCallbacks: FrameRequestCallback[] = [];
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      rafCallbacks.push(callback);
      return rafCallbacks.length;
    });

    try {
      await renderSection();

      const radioGroup = getAuthPanel()?.querySelector<HTMLElement>('[role="radiogroup"]');
      const noneRadio = getModeRadio("None");
      const apiKeyRadio = getModeRadio("API key");
      expect(radioGroup).not.toBeNull();
      expect(noneRadio).toBeDefined();
      expect(apiKeyRadio).toBeDefined();

      // Focusing None and navigating right to API key (Radix RadioGroup arrow-key selection) must NOT hijack focus into the password input.
      await act(async () => {
        noneRadio?.focus();
        apiKeyRadio?.focus();
        apiKeyRadio?.click();
      });
      await act(async () => {
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()?.(0);
        }
      });

      const keyInput = getAuthPanel()?.querySelector<HTMLInputElement>('input[aria-label="GIF search API key"]');
      expect(keyInput).not.toBeNull();
      expect(document.activeElement).not.toBe(keyInput);
      expect(radioGroup?.contains(document.activeElement)).toBe(true);

      // Save key so the configured credential card appears, then verify Replace key DOES focus the password input.
      await act(async () => {
        setNativeInputValue(keyInput, "klipy-focus-key");
      });
      await act(async () => {
        keyInput?.closest("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      await act(async () => {
        await Promise.resolve();
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()?.(0);
        }
      });

      const replaceButton = getPanelButton("Replace key");
      expect(replaceButton).toBeDefined();
      expect(document.activeElement).toBe(replaceButton);

      await act(async () => {
        replaceButton?.click();
      });
      await act(async () => {
        while (rafCallbacks.length > 0) {
          rafCallbacks.shift()?.(0);
        }
      });

      const replaceInput = getAuthPanel()?.querySelector<HTMLInputElement>('input[aria-label="GIF search API key"]');
      expect(replaceInput).not.toBeNull();
      expect(document.activeElement).toBe(replaceInput);
    } finally {
      rafSpy.mockRestore();
    }
  });
});
