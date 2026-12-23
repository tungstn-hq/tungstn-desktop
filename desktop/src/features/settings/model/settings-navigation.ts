import type { LucideIcon } from "lucide-react";
import { Bell, Code2, Info, Keyboard, Music2, Palette, Settings2, Shield, Smile, User, Volume2 } from "lucide-react";

export type SettingsCategoryId = "account" | "app-settings" | "about";

export type SettingsSectionId =
  | "manage-accounts"
  | "profile"
  | "privacy"
  | "security"
  | "emoticons"
  | "soundboard"
  | "developer"
  | "general"
  | "shortcuts"
  | "appearance"
  | "voice"
  | "notifications"
  | "about";

export interface SettingsSectionDefinition {
  id: SettingsSectionId;
  label: string;
  icon: LucideIcon;
}

export interface SettingsSubheadingDefinition {
  id: string;
  label: string;
}

export interface SettingsCategoryDefinition {
  id: SettingsCategoryId;
  label: string;
  sections: SettingsSectionDefinition[];
}

export const DEFAULT_SETTINGS_CATEGORY: SettingsCategoryId = "account";
export const DEFAULT_SETTINGS_SECTION: SettingsSectionId = "manage-accounts";

export function getSettingsCategories(_developerMode: boolean): SettingsCategoryDefinition[] {
  return [
    {
      id: "account",
      label: "Account",
      sections: [
        { id: "manage-accounts", label: "Manage Accounts", icon: User },
        { id: "profile", label: "Profile", icon: User },
        { id: "privacy", label: "Privacy", icon: User },
        { id: "security", label: "Security", icon: Shield },
        { id: "emoticons", label: "Emoticons", icon: Smile },
        { id: "soundboard", label: "Soundboard", icon: Music2 },
      ],
    },
    {
      id: "app-settings",
      label: "App Settings",
      sections: [
        { id: "appearance", label: "Appearance", icon: Palette },
        { id: "general", label: "Behavior & Media", icon: Settings2 },
        { id: "notifications", label: "Notifications", icon: Bell },
        { id: "voice", label: "Voice & Video", icon: Volume2 },
        { id: "shortcuts", label: "Shortcuts", icon: Keyboard },
        { id: "developer", label: "Developer", icon: Code2 },
      ],
    },
    {
      id: "about",
      label: "About",
      sections: [{ id: "about", label: "About", icon: Info }],
    },
  ];
}

export const settingsCategories: SettingsCategoryDefinition[] = getSettingsCategories(false);

export function getSettingsCategory(
  categoryId: SettingsCategoryId,
  developerMode = false,
): SettingsCategoryDefinition | undefined {
  return getSettingsCategories(developerMode).find((category) => category.id === categoryId);
}
