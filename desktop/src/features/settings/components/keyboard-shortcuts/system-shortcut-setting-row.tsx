import { translateCommandTitle } from "@/core/commands/command-title";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import type { CommandId } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import {
  systemShortcutTriggerIsMouse,
} from "@/features/settings/model/system-shortcut-settings";
import { linuxUsesNativeMouseShortcutBackend } from "@/features/settings/model/system-shortcut-platform";
import { systemShortcutDisplayTrigger } from "@/features/settings/model/shortcut-trigger-conversion";
import { useTranslation } from "react-i18next";
import {
  ActionCombobox,
  commandDomainLabel,
  SystemKeybindDisplay,
  SystemKeybindRecorder,
} from "./shortcut-row-controls";
import {
  ShortcutRow,
  ShortcutRowMain,
  ShortcutRowMeta,
} from "./shortcut-row-layout";
import type {
  SystemShortcutEntry,
  SystemShortcutRowsActions,
  SystemShortcutRowsCapabilities,
} from "./system-shortcut-row-model";
import type { SystemShortcutRecordingError } from "./system-shortcut-recording";

interface SystemShortcutSettingRowState {
  isFlashing: boolean;
  isRecording: boolean;
  recordingError: SystemShortcutRecordingError | null;
  disabled: boolean;
}

interface SystemShortcutSettingRowProps {
  entry: SystemShortcutEntry;
  availableCommands: AppCommand[];
  state: SystemShortcutSettingRowState;
  capabilities: SystemShortcutRowsCapabilities;
  actions: Pick<
    SystemShortcutRowsActions,
    | "removeShortcut"
    | "setShortcutEnabled"
    | "startRecording"
    | "updateShortcutAction"
  >;
}

export function SystemShortcutSettingRow({
  entry,
  availableCommands,
  state,
  capabilities,
  actions,
}: SystemShortcutSettingRowProps) {
  const { t } = useTranslation();
  const { setting, command, status } = entry;
  const { isFlashing, isRecording, recordingError, disabled } = state;
  const {
    usesWaylandPortalUi,
    linuxDesktopKind,
    usesDesktopShortcutDialog,
    usesSystemShortcutApprovalRequest,
    systemShortcutPendingApply,
  } = capabilities;
  const {
    removeShortcut,
    setShortcutEnabled,
    startRecording,
    updateShortcutAction,
  } = actions;
  const usesNativeMouseRecorder =
    usesWaylandPortalUi &&
    linuxUsesNativeMouseShortcutBackend(linuxDesktopKind) &&
    systemShortcutTriggerIsMouse(setting.preferredTrigger);
  const usesDesktopDialogForRow =
    usesDesktopShortcutDialog && !usesNativeMouseRecorder;
  const displayTrigger = systemShortcutDisplayTrigger({
    preferredTrigger: setting.preferredTrigger,
    statusTriggerDescription: status?.triggerDescription,
    usesDesktopDialogForRow,
    usesSystemShortcutApprovalRequest,
    systemShortcutPendingApply,
  });

  const rowStatusLabel = (): string => {
    if (!setting.enabled) {
      return String(
        t("settings.shortcuts.system.rowStatus.disabled", {
          defaultValue: " · disabled",
        }),
      );
    }
    if (status?.unsupportedReason) {
      return String(
        t("settings.shortcuts.system.rowStatus.unsupported", {
          defaultValue: " · unsupported: {{reason}}",
          reason: status.unsupportedReason,
        }),
      );
    }
    if (status?.bound) {
      return String(
        usesDesktopShortcutDialog
          ? t("settings.shortcuts.system.rowStatus.assigned", {
              defaultValue: " · assigned",
            })
          : t("settings.shortcuts.system.rowStatus.bound", {
              defaultValue: " · bound",
            }),
      );
    }
    if (systemShortcutPendingApply) {
      return String(
        t("settings.shortcuts.system.rowStatus.pendingApply", {
          defaultValue: " · pending apply",
        }),
      );
    }
    return String(
      t("settings.shortcuts.system.rowStatus.needsSetup", {
        defaultValue: " · needs setup",
      }),
    );
  };

  return (
    <ShortcutRow
      key={setting.commandId}
      isFlashing={isFlashing}
    >
      <ShortcutRowMain variant="system">
        <ActionCombobox
          value={setting.commandId}
          commands={availableCommands}
          disabled={disabled}
          onValueChange={(value) => {
            if (value === setting.commandId) return;
            void updateShortcutAction(setting.commandId, value as CommandId);
          }}
        />

        {usesDesktopDialogForRow ? (
          <SystemKeybindDisplay preferredTrigger={displayTrigger} />
        ) : (
          <SystemKeybindRecorder
            preferredTrigger={displayTrigger}
            isRecording={isRecording}
            isInvalid={recordingError?.reason === "duplicate"}
            disabled={disabled}
            onRecord={() => {
              startRecording({
                kind: "setting",
                commandId: setting.commandId,
              });
            }}
          />
        )}

        <div className="flex items-center gap-3 xl:contents">
          <Button
            type="button"
            size="icon"
            variant="destructive-ghost"
            aria-label={t("settings.shortcuts.system.removeCommandKeybind", {
              defaultValue: "Remove {{command}} system keybind",
              command: translateCommandTitle(t, command),
            })}
            disabled={disabled}
            onClick={() => {
              void removeShortcut(setting.commandId);
            }}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
          <Switch
            checked={setting.enabled}
            disabled={disabled}
            aria-label={t("settings.shortcuts.system.enableCommandKeybind", {
              defaultValue: "Enable {{command}} system keybind",
              command: translateCommandTitle(t, command),
            })}
            onCheckedChange={(enabled) => {
              void setShortcutEnabled(setting.commandId, enabled);
            }}
          />
        </div>
      </ShortcutRowMain>
      <ShortcutRowMeta variant="system">
        <div className="text-muted-foreground">
          {commandDomainLabel(command.domain)}
          {rowStatusLabel()}
        </div>
        {recordingError ? (
          <div className="text-destructive">{recordingError.message}</div>
        ) : null}
      </ShortcutRowMeta>
    </ShortcutRow>
  );
}
