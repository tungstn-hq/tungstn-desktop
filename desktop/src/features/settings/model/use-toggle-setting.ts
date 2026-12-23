import { usePreference } from "@/hooks/use-preference";
import {
  resolveSettingPreferenceKey,
  type SettingsContext,
  type ToggleSettingDefinition,
} from "./settings-registry";

export function useToggleSetting(
  setting: ToggleSettingDefinition,
  context: SettingsContext = { activeClientId: null },
) {
  const preferenceKey =
    resolveSettingPreferenceKey(setting, context) ?? `unavailable.${setting.id}`;
  const preference = usePreference<boolean>(preferenceKey, setting.defaultValue);

  return {
    ...preference,
    isAvailable: !preferenceKey.startsWith("unavailable."),
  };
}
