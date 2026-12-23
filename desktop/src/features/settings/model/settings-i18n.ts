import type { TFunction } from "i18next";
import type {
  SettingsCategoryDefinition,
  SettingsSectionDefinition,
} from "@/features/settings/model/settings-navigation";

export function translateSettingsCategoryLabel(
  t: TFunction,
  category: SettingsCategoryDefinition,
): string {
  switch (category.id) {
    case "account":
      return t("settings.navigation.categories.account", { defaultValue: "Account" });
    case "app-settings":
      return t("settings.navigation.categories.appSettings", { defaultValue: "App Settings" });
    case "about":
      return t("settings.navigation.categories.about", { defaultValue: "About" });
    default:
      return category.label;
  }
}

export function translateSettingsSectionLabel(
  t: TFunction,
  section: SettingsSectionDefinition,
): string {
  switch (section.id) {
    case "manage-accounts":
      return t("settings.navigation.sections.manageAccounts", { defaultValue: "Manage Accounts" });
    case "profile":
      return t("settings.navigation.sections.profile", { defaultValue: "Profile" });
    case "privacy":
      return t("settings.navigation.sections.privacy", { defaultValue: "Privacy" });
    case "security":
      return t("settings.navigation.sections.security", { defaultValue: "Security" });
    case "emoticons":
      return t("settings.navigation.sections.emoticons", { defaultValue: "Emoticons" });
    case "soundboard":
      return t("settings.navigation.sections.soundboard", { defaultValue: "Soundboard" });
    case "developer":
      return t("settings.navigation.sections.developer", { defaultValue: "Developer" });
    case "general":
      return t("settings.navigation.sections.general", { defaultValue: "Behavior & Media" });
    case "shortcuts":
      return t("settings.navigation.sections.shortcuts", { defaultValue: "Shortcuts" });
    case "appearance":
      return t("settings.navigation.sections.appearance", { defaultValue: "Appearance" });
    case "voice":
      return t("settings.navigation.sections.voice", { defaultValue: "Voice & Video" });
    case "notifications":
      return t("settings.navigation.sections.notifications", { defaultValue: "Notifications" });
    case "about":
      return t("settings.navigation.sections.about", { defaultValue: "About" });
    default:
      return section.label;
  }
}
