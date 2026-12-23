import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getPreference } from "@/core/bridge/preferences";
import { reloadExternalThemeFile, setWindowTheme } from "@/core/platform/system-theme";
import {
  commitPreference,
  subscribePreferenceCommits,
} from "@/core/preferences/preference-commits";
import {
  accountScopedPreferenceKey,
  isMachinePreferenceKey,
  preferenceKeys,
  preferenceStorageKey,
} from "@/core/preferences/preference-keys";
import type { PreferenceValue } from "@/core/types";
import {
  applyResolvedThemeToDocument,
  parseCustomThemeColors,
  resolveEffectiveThemePolarity,
  resolveTheme,
  resolveTransparentMaterialDocumentState,
  updateSharedSystemThemeSnapshot,
  useSystemThemeSnapshot,
} from "@/features/theming";
import { useClientStore } from "@/stores/client-store";

export {
  accountScopedPreferenceKey,
  isMachinePreferenceKey,
  preferenceKeys,
};

function isSamePreferenceType(value: PreferenceValue, fallback: PreferenceValue): boolean {
  if (fallback === null) return true;
  if (value === null) return false;
  return typeof value === typeof fallback;
}

export type PreferenceValidator<T extends PreferenceValue> = (
  value: PreferenceValue,
) => value is T;

export function usePreference<T extends PreferenceValue>(
  key: string,
  fallback: T,
  validator?: PreferenceValidator<T>,
) {
  const activeClientId = useClientStore((state) => state.activeClientId);
  const storageKey = preferenceStorageKey(key, activeClientId);
  const [loaded, setLoaded] = useState<{ storageKey: string; value: T; failed?: boolean } | null>(null);

  useEffect(() => {
    let acceptRead = true;
    const apply = (value: PreferenceValue) => {
      const valid = value !== null && (validator ? validator(value) : isSamePreferenceType(value, fallback));
      setLoaded({ storageKey, value: valid ? value as T : fallback });
    };
    const unsubscribe = subscribePreferenceCommits((event) => {
      if (event.storageKey === storageKey) {
        acceptRead = false;
        apply(event.value);
      }
    });

    async function loadPreference() {
      try {
        let value = await getPreference(storageKey);
        if (value === null && storageKey !== key) value = await getPreference(key);
        if (acceptRead) apply(value);
      } catch {
        if (acceptRead) setLoaded({ storageKey, value: fallback, failed: true });
      }
    }

    void loadPreference();
    return () => { acceptRead = false; unsubscribe(); };
  }, [fallback, key, storageKey, validator]);

  const updateValue = async (nextValue: T) => {
    await commitPreference({ key, storageKey, value: nextValue });
  };

  const current = loaded?.storageKey === storageKey ? loaded : null;
  return { value: current ? current.value : fallback, setValue: updateValue, isLoading: !current, loadFailed: current?.failed === true };
}

export function useApplyAppearancePreferences() {
  const theme = usePreference<string>(preferenceKeys.theme, "dark");
  const followSystemTheme = usePreference<boolean>(preferenceKeys.followSystemTheme, true);
  const themePreset = usePreference<string>(preferenceKeys.themePreset, "default");
  const useSystemColors = usePreference<boolean>(preferenceKeys.useSystemColors, false);
  const useExternalThemeFile = usePreference<boolean>(preferenceKeys.useExternalThemeFile, false);
  const transparentMaterial = usePreference<boolean>(preferenceKeys.transparentMaterial, false);
  const themeCustomColorsRaw = usePreference<string>(preferenceKeys.themeCustomColors, "");
  const appScale = usePreference<number>(preferenceKeys.appScale, 1);
  const textScale = usePreference<number>(preferenceKeys.textScale, 1);
  const systemSnapshot = useSystemThemeSnapshot();

  const customColors = useMemo(
    () => parseCustomThemeColors(themeCustomColorsRaw.value),
    [themeCustomColorsRaw.value],
  );

  useEffect(() => {
    const root = document.documentElement;
    const scale = String(appScale.value);
    root.style.setProperty("--app-scale", scale);
    root.style.setProperty("zoom", scale);
  }, [appScale.value]);

  useEffect(() => {
    document.documentElement.style.setProperty("--text-scale", String(textScale.value));
    document.documentElement.style.fontSize = `${textScale.value * 100}%`;
  }, [textScale.value]);

  const themePreferencesReady =
    !theme.isLoading
    && !followSystemTheme.isLoading
    && !themePreset.isLoading
    && !useSystemColors.isLoading
    && !useExternalThemeFile.isLoading
    && !transparentMaterial.isLoading
    && !themeCustomColorsRaw.isLoading;

  const prevUseExternalThemeFileRef = useRef<boolean | null>(null);

  useEffect(() => {
    if (!themePreferencesReady) return;
    const previous = prevUseExternalThemeFileRef.current;
    prevUseExternalThemeFileRef.current = useExternalThemeFile.value;
    if (
      previous === false
      && useExternalThemeFile.value
      && systemSnapshot.platform === "linux"
    ) {
      void reloadExternalThemeFile().then((refreshed) => {
        if (refreshed) {
          updateSharedSystemThemeSnapshot(refreshed);
        }
      });
    }
  }, [systemSnapshot.platform, themePreferencesReady, useExternalThemeFile.value]);

  useLayoutEffect(() => {
    if (!themePreferencesReady) return;

    const { polarity, themeSource } = resolveEffectiveThemePolarity({
      theme: theme.value,
      followSystemTheme: followSystemTheme.value,
      useExternalThemeFile: useExternalThemeFile.value,
      systemSnapshot,
    });

    const resolved = resolveTheme({
      presetId: themePreset.value,
      polarity,
      useSystemColors: useSystemColors.value,
      useExternalThemeFile: useExternalThemeFile.value,
      customColors,
      systemSnapshot,
    });

    const transparentMaterialState = resolveTransparentMaterialDocumentState({
      enabled: transparentMaterial.value,
      systemSnapshot,
    });

    applyResolvedThemeToDocument(resolved, document.documentElement, transparentMaterialState);

    void setWindowTheme({
      themeSource,
      backgroundColorHex: resolved.windowBackgroundHex,
      transparentMaterial: transparentMaterial.value,
    }).then((updatedSnapshot) => {
      if (
        updatedSnapshot
        && themeSource === "system"
        && updatedSnapshot.shouldUseDarkColors !== systemSnapshot.shouldUseDarkColors
      ) {
        updateSharedSystemThemeSnapshot(updatedSnapshot);
      }
    });
  }, [
    customColors,
    followSystemTheme.value,
    systemSnapshot,
    theme.value,
    themePreferencesReady,
    themePreset.value,
    transparentMaterial.value,
    useExternalThemeFile.value,
    useSystemColors.value,
  ]);
}
