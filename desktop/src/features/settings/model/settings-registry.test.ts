import { describe, expect, it } from "vitest";
import { getSettingsCategories } from "./settings-navigation";
import {
  getRegisteredSettings,
  resolveSettingPreferenceKey,
  settings,
} from "./settings-registry";

describe("settings registry", () => {
  it("registers unique settings that all point at a real settings section", () => {
    const registered = getRegisteredSettings();
    const ids = registered.map((setting) => setting.id);
    const sectionIds = new Set(
      getSettingsCategories(false).flatMap((category) =>
        category.sections.map((section) => section.id),
      ),
    );

    expect(new Set(ids).size).toBe(ids.length);
    expect(registered.length).toBeGreaterThan(40);
    expect(registered.every((setting) => sectionIds.has(setting.sectionId))).toBe(true);
  });

  it("uses the registered preference metadata for inline toggles", () => {
    expect(
      resolveSettingPreferenceKey(settings.appearance.followSystemTheme, {
        activeClientId: null,
      }),
    ).toBe("ui.follow_system_theme");
    expect(settings.appearance.followSystemTheme.defaultValue).toBe(true);
  });

  it("resolves account-scoped toggles only when an account is available", () => {
    expect(
      resolveSettingPreferenceKey(settings.account.readReceipts, {
        activeClientId: null,
      }),
    ).toBeNull();
    expect(
      resolveSettingPreferenceKey(settings.account.readReceipts, {
        activeClientId: "client-1",
      }),
    ).toBe("accounts.client-1.privacy.read_receipts");
    expect(
      resolveSettingPreferenceKey(settings.account.showReadReceipts, {
        activeClientId: null,
      }),
    ).toBeNull();
    expect(
      resolveSettingPreferenceKey(settings.account.showReadReceipts, {
        activeClientId: "client-1",
      }),
    ).toBe("accounts.client-1.privacy.show_read_receipts");
    expect(settings.account.showReadReceipts.defaultValue).toBe(true);
  });

  it("registers the On startup route setting under general with search keywords", () => {
    expect(settings.general.startupView).toEqual({
      id: "general.startup-view",
      keywords: ["startup", "launch", "continue", "inbox", "previous view"],
      kind: "route",
      sectionId: "general",
      titleDefault: "On startup",
      titleKey: "settings.general.startup.label",
    });
    expect(getRegisteredSettings()).toContain(settings.general.startupView);
  });

  it("registers autoLoadRemoteGifLinks under general with defaultValue false", () => {
    expect(settings.general.autoLoadRemoteGifLinks).toEqual({
      defaultValue: false,
      id: "general.auto-load-remote-gif-links",
      keywords: ["gif", "webp", "remote", "external", "auto-load", "preview", "image", "trusted", "origin", "hosts"],
      kind: "toggle",
      paletteMode: "toggle",
      preferenceKey: "media.auto_load_remote_gif_links",
      sectionId: "general",
      titleDefault: "Auto-load external GIF links",
      titleKey: "settings.general.thirdParty.autoLoadRemoteGifs.title",
    });
    expect(
      resolveSettingPreferenceKey(settings.general.autoLoadRemoteGifLinks, {
        activeClientId: "client-1",
      }),
    ).toBe("media.auto_load_remote_gif_links");
    expect(getRegisteredSettings()).toContain(settings.general.autoLoadRemoteGifLinks);
  });

  it("registers gifSearchAuth as a general route setting with authentication search keywords", () => {
    expect(settings.general.gifSearchAuth).toEqual({
      id: "general.gif-search-auth",
      keywords: [
        "GIF",
        "Tenor",
        "Klipy",
        "KLIPY",
        "API key",
        "OpenID",
        "auth",
        "authentication",
        "Matrix",
        "token",
        "endpoint",
      ],
      kind: "route",
      sectionId: "general",
      titleDefault: "GIF Search Authentication",
      titleKey: "settings.general.thirdParty.gifSearchAuth.title",
    });
    expect(getRegisteredSettings()).toContain(settings.general.gifSearchAuth);
    expect(
      getRegisteredSettings().some((setting) => setting.id === "general.gif-search-matrix-auth"),
    ).toBe(false);
  });

  it("registers useExternalThemeFile only when external theme file support is enabled for Linux", () => {
    expect(getRegisteredSettings({ hasExternalThemeFile: true })).toContain(
      settings.appearance.useExternalThemeFile,
    );
    expect(getRegisteredSettings({ hasExternalThemeFile: false })).not.toContain(
      settings.appearance.useExternalThemeFile,
    );
  });
});
