import { useState } from "react";
import {
  configureGlobalShortcuts,
  getGlobalShortcutsStatus,
  openInputMonitoringSettings,
  reloadGlobalShortcuts,
  resetGlobalShortcuts,
} from "@/core/bridge/desktop-integration";
import { useGlobalShortcutStatus } from "@/core/shortcuts/use-global-shortcut-status";
import type { GlobalShortcutsStatus } from "@/core/types";

interface NativeGlobalShortcutsPreference {
  value: boolean;
  setValue: (enabled: boolean) => Promise<void>;
}

interface UseSystemShortcutStatusOptions {
  usesWaylandPortalUi: boolean;
  nativeGlobalShortcutsPreference: NativeGlobalShortcutsPreference;
}

export function useSystemShortcutStatusController({
  usesWaylandPortalUi,
  nativeGlobalShortcutsPreference,
}: UseSystemShortcutStatusOptions) {
  const { globalStatus, setGlobalStatus } = useGlobalShortcutStatus();
  const [configureBusy, setConfigureBusy] = useState(false);
  const [inputMonitoringSettingsBusy, setInputMonitoringSettingsBusy] =
    useState(false);
  const supportsNativeShortcutToggle = !usesWaylandPortalUi;
  const nativeGlobalShortcutsEnabled =
    !supportsNativeShortcutToggle || nativeGlobalShortcutsPreference.value;
  const nativeHelperStarted =
    nativeGlobalShortcutsEnabled &&
    (globalStatus.state === "Ready" || globalStatus.state === "NeedsSetup");
  const systemShortcutsLocked =
    supportsNativeShortcutToggle && !nativeHelperStarted;

  const reloadSystemShortcutsStatus = async () => {
    await reloadGlobalShortcuts();
    setGlobalStatus(await getGlobalShortcutsStatus());
  };

  const setNativeGlobalShortcutsEnabled = async (enabled: boolean) => {
    await nativeGlobalShortcutsPreference.setValue(enabled);
    await reloadSystemShortcutsStatus();
  };

  const requestSystemShortcutBinding = () => {
    setConfigureBusy(true);
    const request = configureGlobalShortcuts().then(getGlobalShortcutsStatus);
    void request
      .then(setGlobalStatus)
      .catch((error) => {
        setGlobalStatus((status) => ({
          ...status,
          ...statusWithError(error),
        }));
      })
      .finally(() => setConfigureBusy(false));
  };

  const resetSystemShortcutAssignments = () => {
    setConfigureBusy(true);
    const request = resetGlobalShortcuts().then(getGlobalShortcutsStatus);
    void request
      .then(setGlobalStatus)
      .catch((error) => {
        setGlobalStatus((status) => ({
          ...status,
          ...statusWithError(error),
        }));
      })
      .finally(() => setConfigureBusy(false));
  };

  const openInputMonitoringSettingsPage = () => {
    setInputMonitoringSettingsBusy(true);
    void openInputMonitoringSettings()
      .catch((error) => {
        setGlobalStatus((status) => ({
          ...status,
          ...statusWithError(error),
        }));
      })
      .finally(() => setInputMonitoringSettingsBusy(false));
  };

  return {
    globalStatus,
    configureBusy,
    inputMonitoringSettingsBusy,
    supportsNativeShortcutToggle,
    nativeGlobalShortcutsEnabled,
    nativeHelperStarted,
    systemShortcutsLocked,
    reloadSystemShortcutsStatus,
    setNativeGlobalShortcutsEnabled,
    requestSystemShortcutBinding,
    resetSystemShortcutAssignments,
    openInputMonitoringSettingsPage,
  };
}

function statusWithError(error: unknown): Pick<
  GlobalShortcutsStatus,
  "message" | "state"
> {
  return {
    state: "Error",
    message: error instanceof Error ? error.message : String(error),
  };
}
