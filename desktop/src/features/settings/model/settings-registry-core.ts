import type { ParseKeys, TFunction } from "i18next";
import type { SettingsSectionId } from "./settings-navigation";

export interface SettingsContext {
  activeClientId: string | null;
}

interface SettingDefinitionBase {
  id: string;
  sectionId: SettingsSectionId;
  titleKey: ParseKeys;
  titleDefault: string;
  keywords: readonly string[];
}

export interface RouteSettingDefinition extends SettingDefinitionBase {
  kind: "route";
}

export interface ToggleSettingDefinition extends SettingDefinitionBase {
  kind: "toggle";
  defaultValue: boolean;
  paletteMode: "route" | "toggle";
  preferenceKey: string | ((context: SettingsContext) => string | null);
}

export type SettingDefinition = RouteSettingDefinition | ToggleSettingDefinition;

export function defineRouteSetting(
  id: string,
  sectionId: SettingsSectionId,
  titleKey: ParseKeys,
  titleDefault: string,
  keywords: readonly string[] = [],
): RouteSettingDefinition {
  const definition: RouteSettingDefinition = {
    id,
    kind: "route",
    sectionId,
    titleKey,
    titleDefault,
    keywords,
  };
  return definition;
}

export function defineToggleSetting(
  id: string,
  sectionId: SettingsSectionId,
  titleKey: ParseKeys,
  titleDefault: string,
  preferenceKey: ToggleSettingDefinition["preferenceKey"],
  defaultValue: boolean,
  keywords: readonly string[] = [],
  paletteMode: ToggleSettingDefinition["paletteMode"] = "toggle",
): ToggleSettingDefinition {
  const definition: ToggleSettingDefinition = {
    id,
    kind: "toggle",
    sectionId,
    titleKey,
    titleDefault,
    preferenceKey,
    defaultValue,
    paletteMode,
    keywords,
  };
  return definition;
}

export const accountPreference =
  (resolve: (clientId: string) => string) =>
  ({ activeClientId }: SettingsContext): string | null =>
    activeClientId ? resolve(activeClientId) : null;

export function translateSettingTitle(t: TFunction, setting: SettingDefinition): string {
  return t(setting.titleKey, { defaultValue: setting.titleDefault });
}

export function resolveSettingPreferenceKey(
  setting: ToggleSettingDefinition,
  context: SettingsContext,
): string | null {
  return typeof setting.preferenceKey === "function"
    ? setting.preferenceKey(context)
    : setting.preferenceKey;
}

export function settingTargetId(setting: SettingDefinition): string {
  return `setting-${setting.id}`;
}
