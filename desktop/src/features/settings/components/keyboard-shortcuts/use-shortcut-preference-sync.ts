import { useEffect, useRef } from "react";
import { getPreference } from "@/core/bridge/preferences";
import type { CustomShortcutMap } from "@/core/shortcuts/keymap";
import {
  serializeCustomShortcutMap,
} from "@/core/shortcuts/keymap";
import { commandIds } from "@/core/commands/ids";
import { commitPreference } from "@/core/preferences/preference-commits";
import { preferenceKeys } from "@/core/preferences/preference-keys";
import {
  defaultPushToTalkSystemShortcutSetting,
  keyboardShortcutsWithoutActiveSystemShortcuts,
  serializeSystemShortcutSettings,
  type SystemShortcutSetting,
} from "@/features/settings/model/system-shortcut-settings";

interface ShortcutPreference<T> {
  value: T;
  setValue: (value: T) => Promise<void>;
  isLoading: boolean;
}

interface UseShortcutPreferenceSyncOptions {
  shortcutsPreference: ShortcutPreference<string>;
  systemShortcutsPreference: ShortcutPreference<string>;
  customShortcuts: CustomShortcutMap;
  systemShortcutSettings: SystemShortcutSetting[];
  reloadSystemShortcutsStatus: () => Promise<void>;
}

export function useShortcutPreferenceSync({
  shortcutsPreference,
  systemShortcutsPreference,
  customShortcuts,
  systemShortcutSettings,
  reloadSystemShortcutsStatus,
}: UseShortcutPreferenceSyncOptions): void {
  const pushToTalkMigrationStartedRef = useRef(false);

  useEffect(() => {
    if (systemShortcutsPreference.isLoading) return;
    if (pushToTalkMigrationStartedRef.current) return;
    pushToTalkMigrationStartedRef.current = true;

    void (async () => {
      const migrated = await getPreference(
        preferenceKeys.pushToTalkSystemShortcutMigrated,
      ).catch(() => null);
      if (migrated === true) return;

      if (
        systemShortcutSettings.some(
          (setting) => setting.commandId === commandIds.voicePushToTalk,
        )
      ) {
        await commitPreference({
          key: preferenceKeys.pushToTalkSystemShortcutMigrated,
          value: true,
        }).catch(() => undefined);
        return;
      }

      await systemShortcutsPreference.setValue(
        serializeSystemShortcutSettings([
          ...systemShortcutSettings,
          defaultPushToTalkSystemShortcutSetting,
        ]),
      );
      await reloadSystemShortcutsStatus();
      await commitPreference({
        key: preferenceKeys.pushToTalkSystemShortcutMigrated,
        value: true,
      }).catch(() => undefined);
    })();
  }, [
    reloadSystemShortcutsStatus,
    systemShortcutSettings,
    systemShortcutsPreference,
  ]);

  useEffect(() => {
    if (shortcutsPreference.isLoading || systemShortcutsPreference.isLoading) {
      return;
    }

    const next = keyboardShortcutsWithoutActiveSystemShortcuts(
      customShortcuts,
      systemShortcutSettings,
    );
    if (
      serializeCustomShortcutMap(next) ===
      serializeCustomShortcutMap(customShortcuts)
    ) {
      return;
    }
    void shortcutsPreference.setValue(serializeCustomShortcutMap(next));
  }, [
    customShortcuts,
    shortcutsPreference,
    systemShortcutSettings,
    systemShortcutsPreference.isLoading,
  ]);
}
