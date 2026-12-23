import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS_CATEGORY,
  DEFAULT_SETTINGS_SECTION,
  getSettingsCategory,
  getSettingsCategories,
  settingsCategories,
} from "@/features/settings/model/settings-navigation";

describe("settings navigation", () => {
  it("keeps the default category and section aligned with the exported navigation tree", () => {
    const defaultCategory = getSettingsCategory(DEFAULT_SETTINGS_CATEGORY);

    expect(DEFAULT_SETTINGS_CATEGORY).toBe("account");
    expect(DEFAULT_SETTINGS_SECTION).toBe("manage-accounts");
    expect(defaultCategory).toBeDefined();
    expect(
      settingsCategories.some((category) =>
        category.sections.some((section) => section.id === DEFAULT_SETTINGS_SECTION)),
    ).toBe(true);
  });

  it("returns the matching category definition", () => {
    const category = getSettingsCategory("app-settings");

    expect(category?.label).toBe("App Settings");
    expect(category?.sections.map((section) => section.id)).toEqual([
      "appearance",
      "general",
      "notifications",
      "voice",
      "shortcuts",
      "developer",
    ]);
    expect(category?.sections.find((section) => section.id === "general")?.label).toBe("Behavior & Media");
    expect(category?.sections.find((section) => section.id === "voice")?.label).toBe("Voice & Video");
  });

  it("includes the privacy tab in the account category", () => {
    const category = getSettingsCategory("account");

    expect(category?.sections.map((section) => section.id)).toEqual([
      "manage-accounts",
      "profile",
      "privacy",
      "security",
      "emoticons",
      "soundboard",
    ]);
  });

  it("keeps the developer tab reachable so developer mode can be enabled", () => {
    const withoutDeveloper = getSettingsCategory("app-settings", false);
    const withDeveloper = getSettingsCategory("app-settings", true);

    expect(withoutDeveloper?.sections.map((section) => section.id)).toContain("developer");
    expect(withDeveloper?.sections.map((section) => section.id)).toEqual([
      "appearance",
      "general",
      "notifications",
      "voice",
      "shortcuts",
      "developer",
    ]);
  });

  it("keeps the exported default categories aligned with developer mode off", () => {
    expect(settingsCategories).toEqual(getSettingsCategories(false));
  });
});
