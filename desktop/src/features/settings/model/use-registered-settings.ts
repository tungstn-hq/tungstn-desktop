import { useMemo } from "react";
import { useSystemThemeSnapshot } from "@/features/theming";
import { getRegisteredSettings } from "./settings-registry";
import type { SettingDefinition } from "./settings-registry-core";

export function useRegisteredSettings(): readonly SettingDefinition[] {
  const systemSnapshot = useSystemThemeSnapshot();
  const hasExternalThemeFile =
    systemSnapshot.platform === "linux" && systemSnapshot.externalTheme !== null;
  return useMemo(
    () => getRegisteredSettings({ hasExternalThemeFile }),
    [hasExternalThemeFile],
  );
}
