import { useState } from "react";
import { StatusPanel } from "@/components/ui/status-panel";
import { useShortcutPreferences } from "@/core/shortcuts/use-shortcut-bindings";
import {
  KeyboardShortcutRows,
} from "@/features/settings/components/keyboard-shortcuts/keyboard-shortcut-rows";
import type { RecordingKeyboardShortcutTarget } from "@/features/settings/components/keyboard-shortcuts/keyboard-shortcut-recording";
import {
  SystemShortcutActions,
} from "@/features/settings/components/keyboard-shortcuts/system-shortcut-actions";
import { SystemShortcutStatusPanel } from "@/features/settings/components/keyboard-shortcuts/system-shortcut-status-panel";
import {
  SystemShortcutRows,
  type RecordingSystemShortcutTarget,
  type SystemShortcutRecordingError,
} from "@/features/settings/components/keyboard-shortcuts/system-shortcut-rows";
import { useCopiedSystemShortcutSnippet } from "@/features/settings/components/keyboard-shortcuts/use-copied-system-shortcut-snippet";
import { useKeyboardShortcutRecording } from "@/features/settings/components/keyboard-shortcuts/use-keyboard-shortcut-recording";
import { useShortcutPreferenceSync } from "@/features/settings/components/keyboard-shortcuts/use-shortcut-preference-sync";
import { useShortcutSettingsActions } from "@/features/settings/components/keyboard-shortcuts/use-shortcut-settings-actions";
import { useShortcutSettingsViewModel } from "@/features/settings/components/keyboard-shortcuts/use-shortcut-settings-view-model";
import { useSystemShortcutRecording } from "@/features/settings/components/keyboard-shortcuts/use-system-shortcut-recording";
import { useSystemShortcutStatusController } from "@/features/settings/components/keyboard-shortcuts/use-system-shortcut-status";
import { useShortcutRowFlash } from "@/features/settings/components/keyboard-shortcuts/use-shortcut-row-flash";
import { SettingsCard } from "@/features/settings/components/settings-card";
import { settings } from "@/features/settings/model/settings-registry";
import { useToggleSetting } from "@/features/settings/model/use-toggle-setting";
import {
  isLinuxPlatform,
  isMacPlatform,
} from "@/features/settings/model/system-shortcut-platform";
import { useTranslation } from "react-i18next";

export function KeyboardShortcutsSettingsSection() {
  const { t } = useTranslation();
  const { keyboard: shortcutsPreference, system: systemShortcutsPreference, customShortcuts, systemShortcutSettings } = useShortcutPreferences();
  const nativeGlobalShortcutsPreference = useToggleSetting(
    settings.shortcuts.nativeGlobalShortcuts,
  );
  const [recordingKeyboardShortcut, setRecordingKeyboardShortcut] =
    useState<RecordingKeyboardShortcutTarget>(null);
  const [recordingSystemCommand, setRecordingSystemCommand] =
    useState<RecordingSystemShortcutTarget>(null);
  const [systemShortcutRecordingError, setSystemShortcutRecordingError] =
    useState<SystemShortcutRecordingError | null>(null);
  const { copiedSnippet, copySnippet } = useCopiedSystemShortcutSnippet();
  const usesWaylandPortalUi = isLinuxPlatform();
  const usesMacInputMonitoringUi = isMacPlatform();
  const {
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
  } = useSystemShortcutStatusController({
    usesWaylandPortalUi,
    nativeGlobalShortcutsPreference,
  });
  useShortcutPreferenceSync({
    shortcutsPreference,
    systemShortcutsPreference,
    customShortcuts,
    systemShortcutSettings,
    reloadSystemShortcutsStatus,
  });
  const shortcutActions = useShortcutSettingsActions({
    customShortcuts,
    systemShortcutSettings,
    shortcutsPreference,
    systemShortcutsPreference,
    reloadSystemShortcutsStatus,
  });
  const {
    draftKeyboardShortcuts,
    draftSystemShortcuts,
    keyboardShortcutOrder,
  } = shortcutActions;

  const shortcutView = useShortcutSettingsViewModel({
    customShortcuts,
    systemShortcutSettings,
    draftKeyboardShortcuts,
    keyboardShortcutOrder,
    draftSystemShortcuts,
    globalStatus,
    usesWaylandPortalUi,
    usesMacInputMonitoringUi,
    configureBusy,
    systemShortcutsPreferenceLoading: systemShortcutsPreference.isLoading,
    systemShortcutsLocked,
    supportsNativeShortcutToggle,
    nativeGlobalShortcutsEnabled,
  });
  const flashedShortcutRows = useShortcutRowFlash({
    effectiveKeyboardShortcuts: shortcutView.effectiveKeyboardShortcuts,
    draftKeyboardShortcuts,
    systemShortcutSettings,
    draftSystemShortcuts,
    globalShortcuts: globalStatus.shortcuts,
    recordingKeyboardShortcut,
    recordingSystemCommand,
  });

  useKeyboardShortcutRecording({
    recordingShortcut: recordingKeyboardShortcut,
    draftRows: draftKeyboardShortcuts,
    actions: {
      clearSystemRecording: () => setRecordingSystemCommand(null),
      setRecordingShortcut: setRecordingKeyboardShortcut,
      updateShortcut: shortcutActions.updateShortcut,
      commitDraftShortcut: shortcutActions.commitDraftKeyboardShortcut,
      updateDraftShortcut: shortcutActions.updateDraftKeyboardShortcut,
    },
  });
  useSystemShortcutRecording({
    recordingCommand: recordingSystemCommand,
    systemShortcutSettings,
    draftRows: draftSystemShortcuts,
    desktopEnvironment: globalStatus.desktopEnvironment ?? null,
    actions: {
      clearKeyboardRecording: () => setRecordingKeyboardShortcut(null),
      setRecordingCommand: setRecordingSystemCommand,
      setRecordingError: setSystemShortcutRecordingError,
      updateSystemShortcut: shortcutActions.updateSystemShortcut,
      updateDraftShortcut: shortcutActions.updateDraftSystemShortcut,
    },
  });

  return (
    <div className="space-y-10">
      <SettingsCard
        setting={settings.shortcuts.system}
        description={shortcutView.systemShortcutPresentation.description}
      >
        <div className="space-y-4">
          <SystemShortcutStatusPanel
            backendLabel={shortcutView.systemShortcutPresentation.backendLabel}
            statusLabel={shortcutView.systemShortcutPresentation.statusLabel}
            message={globalStatus.message}
            backendReady={shortcutView.systemShortcutBackendReady}
            desktopEnvironment={shortcutView.linuxDesktopEnvironment}
            portalVersion={globalStatus.version}
            showInputMonitoringSettingsButton={
              shortcutView.showInputMonitoringSettingsButton
            }
            inputMonitoringSettingsBusy={inputMonitoringSettingsBusy}
            onOpenInputMonitoringSettings={openInputMonitoringSettingsPage}
            supportsNativeShortcutToggle={supportsNativeShortcutToggle}
            nativeHelperStarted={nativeHelperStarted}
            nativeGlobalShortcutsEnabled={nativeGlobalShortcutsEnabled}
            nativeGlobalShortcutsPreferenceLoading={
              nativeGlobalShortcutsPreference.isLoading
            }
            onSetNativeGlobalShortcutsEnabled={(enabled) => {
              void setNativeGlobalShortcutsEnabled(enabled);
            }}
          />

          {usesWaylandPortalUi && (
            <SystemShortcutActions
              request={{
                visible: shortcutView.showSystemShortcutRequestButton,
                pendingApply: shortcutView.systemShortcutPendingApply,
                disabled: shortcutView.systemShortcutRequestDisabled,
                label: shortcutView.systemShortcutPresentation.configureLabel,
                onRequest: requestSystemShortcutBinding,
              }}
              resetAssignments={{
                visible:
                  shortcutView.showResetSystemShortcutAssignmentsButton,
                disabled:
                  configureBusy ||
                  systemShortcutsPreference.isLoading ||
                  systemShortcutsLocked,
                onReset: resetSystemShortcutAssignments,
              }}
              hyprlandConfig={{
                visible: shortcutView.showHyprlandConfigHelpers,
                hasLuaConfig: shortcutView.hasHyprlandLuaGlobalConfig,
                hasHyprlangConfig: shortcutView.hasHyprlandGlobalConfig,
                copiedSnippet,
                onCopyLua: () =>
                  copySnippet(
                    "hyprland-lua-global",
                    shortcutView.hyprlandLuaGlobalConfig,
                  ),
                onCopyHyprlang: () =>
                  copySnippet(
                    "hyprland-global",
                    shortcutView.hyprlandGlobalConfig,
                  ),
              }}
            />
          )}

          <div className="border-t border-border/70 pt-5">
            <StatusPanel
              variant={
                shortcutView.usesDesktopShortcutDialog ? "info" : "warning"
              }
            >
              {shortcutView.systemShortcutPresentation.recordingWarning}
            </StatusPanel>

            <div className="mt-6 border-t border-border/70 pt-6">
              <SystemShortcutRows
                model={shortcutView.systemRowsModel}
                state={{
                  flashedRowKeys: flashedShortcutRows,
                  recordingCommand: recordingSystemCommand,
                  recordingError: systemShortcutRecordingError,
                  disabled:
                    systemShortcutsPreference.isLoading ||
                    systemShortcutsLocked,
                  canAddDraft: shortcutView.systemCanAddDraft,
                }}
                capabilities={shortcutView.systemRowsCapabilities}
                actions={{
                  updateShortcutAction:
                    shortcutActions.updateSystemShortcutAction,
                  startRecording: (target) => {
                    setSystemShortcutRecordingError(null);
                    setRecordingSystemCommand(target);
                  },
                  removeShortcut: shortcutActions.removeSystemShortcut,
                  setShortcutEnabled:
                    shortcutActions.setSystemShortcutEnabled,
                  updateDraft: shortcutActions.updateDraftSystemShortcut,
                  commitDraft: shortcutActions.commitDraftSystemShortcut,
                  removeDraft: shortcutActions.removeDraftSystemShortcut,
                  addDraft: shortcutActions.addDraftSystemShortcut,
                }}
              />
            </div>
          </div>
        </div>
      </SettingsCard>

      <SettingsCard
        setting={settings.shortcuts.keyboard}
        description={t("settings.shortcuts.keyboard.description", {
          defaultValue: "Customize focused in-app shortcuts.",
        })}
      >
        <KeyboardShortcutRows
          model={shortcutView.keyboardRowsModel}
          state={{
            flashedRowKeys: flashedShortcutRows,
            recordingShortcut: recordingKeyboardShortcut,
            disabled: shortcutsPreference.isLoading,
            canAddDraft: shortcutView.keyboardCanAddDraft,
          }}
          actions={{
            updateShortcutAction:
              shortcutActions.updateKeyboardShortcutAction,
            startRecording: setRecordingKeyboardShortcut,
            removeShortcut: shortcutActions.removeKeyboardShortcut,
            resetShortcut: shortcutActions.resetShortcut,
            updateDraft: shortcutActions.updateDraftKeyboardShortcut,
            commitDraft: shortcutActions.commitDraftKeyboardShortcut,
            removeDraft: shortcutActions.removeDraftKeyboardShortcut,
            addDraft: shortcutActions.addDraftKeyboardShortcut,
          }}
        />
      </SettingsCard>
    </div>
  );
}
