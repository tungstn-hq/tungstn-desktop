import { getElectronApi } from "@/core/platform/electron-api";
import { accountSettings } from "./settings-catalog-account";
import {
  aboutSettings,
  appearanceSettings,
  generalSettings,
  notificationSettings,
  shortcutSettings,
  voiceSettings,
} from "./settings-catalog-application";
import type { SettingDefinition } from "./settings-registry-core";
import { isLinuxPlatform } from "./system-shortcut-platform";

export const settings = {
  account: accountSettings,
  appearance: appearanceSettings,
  general: generalSettings,
  notifications: notificationSettings,
  voice: voiceSettings,
  shortcuts: shortcutSettings,
  about: aboutSettings,
} as const;

export interface RegisteredSettingsOptions {
  hasExternalThemeFile?: boolean;
}

export function getRegisteredSettings(
  options?: RegisteredSettingsOptions,
): readonly SettingDefinition[] {
  const hasUpdater = Boolean(getElectronApi()?.updates);
  const hasExternalThemeFile = options?.hasExternalThemeFile
    ?? (typeof navigator !== "undefined" && isLinuxPlatform(navigator.platform));
  return Object.values(settings).flatMap((group) => Object.values(group))
    .filter((setting) => setting !== generalSettings.updateBehavior || hasUpdater)
    .filter((setting) => setting !== appearanceSettings.useExternalThemeFile || hasExternalThemeFile);
}

export {
  resolveSettingPreferenceKey,
  settingTargetId,
  translateSettingTitle,
} from "./settings-registry-core";
export type {
  RouteSettingDefinition,
  SettingDefinition,
  SettingsContext,
  ToggleSettingDefinition,
} from "./settings-registry-core";
