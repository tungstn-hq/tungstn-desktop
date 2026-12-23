import { useMemo } from "react";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { parseCustomShortcutMap, resolveFocusedShortcuts } from "./keymap";
import { defaultSystemShortcutSettingsJson, parseSystemShortcutSettings } from "./system-shortcut-preferences";

export function useShortcutPreferences() {
  const keyboard = usePreference<string>(preferenceKeys.keyboardShortcuts, "{}");
  const system = usePreference<string>(preferenceKeys.systemShortcuts, defaultSystemShortcutSettingsJson);
  const customShortcuts = useMemo(() => parseCustomShortcutMap(keyboard.value), [keyboard.value]);
  const systemShortcutSettings = useMemo(() => parseSystemShortcutSettings(system.value), [system.value]);
  return { keyboard, system, customShortcuts, systemShortcutSettings };
}

export function useShortcutBindings() {
  const { keyboard, system, customShortcuts, systemShortcutSettings } = useShortcutPreferences();
  const bindings = useMemo(() => keyboard.isLoading || system.isLoading ? [] :
    resolveFocusedShortcuts(customShortcuts, systemShortcutSettings),
  [keyboard.isLoading, system.isLoading, customShortcuts, systemShortcutSettings]);
  return { bindings, systemShortcutSettings, loading: keyboard.isLoading || system.isLoading };
}
