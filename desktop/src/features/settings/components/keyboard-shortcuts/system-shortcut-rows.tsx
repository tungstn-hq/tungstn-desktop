import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { CommandId } from "@/core/commands/ids";
import { useTranslation } from "react-i18next";
import {
  draftSystemShortcutRowKey,
  ShortcutRowsHeader,
  systemShortcutRowKey,
} from "./shortcut-row-layout";
import { SystemShortcutDraftRow } from "./system-shortcut-draft-row";
import {
  type SystemShortcutRowsActions,
  type SystemShortcutRowsCapabilities,
  type SystemShortcutRowsModel,
  type SystemShortcutRowsState,
} from "./system-shortcut-row-model";
import {
  systemRecordingTargetKey,
} from "./system-shortcut-recording";
import { SystemShortcutSettingRow } from "./system-shortcut-setting-row";

export {
  systemRecordingTargetKey,
  type RecordingSystemShortcutTarget,
  type SystemShortcutRecordingError,
} from "./system-shortcut-recording";

interface SystemShortcutRowsProps {
  model: SystemShortcutRowsModel;
  state: SystemShortcutRowsState;
  capabilities: SystemShortcutRowsCapabilities;
  actions: SystemShortcutRowsActions;
}

export function SystemShortcutRows({
  model,
  state,
  capabilities,
  actions,
}: SystemShortcutRowsProps) {
  const { t } = useTranslation();
  const {
    entries,
    draftRows,
    systemActionCommands,
    configuredCommandIds,
  } = model;
  const {
    flashedRowKeys,
    recordingCommand,
    recordingError,
    disabled,
    canAddDraft,
  } = state;

  const availableCommandsForSetting = (commandId: CommandId) =>
    systemActionCommands.filter(
      (action) => action.id === commandId || !configuredCommandIds.has(action.id),
    );
  const availableCommandsForDraft = () =>
    systemActionCommands.filter(
      (command) => !configuredCommandIds.has(command.id),
    );

  return (
    <div className="overflow-hidden rounded-xl border border-border/70 bg-card" data-settings-group>
      <ShortcutRowsHeader
        variant="system"
        actionLabel={t("settings.shortcuts.columns.action", {
          defaultValue: "Action",
        })}
        keybindLabel={t("settings.shortcuts.columns.keybind", {
          defaultValue: "Keybind",
        })}
      />
      {entries.map((entry) => {
        const rowKey = systemShortcutRowKey(entry.setting.commandId);
        const targetKey = systemRecordingTargetKey({
          kind: "setting",
          commandId: entry.setting.commandId,
        });
        return (
          <SystemShortcutSettingRow
            key={entry.setting.commandId}
            entry={entry}
            availableCommands={availableCommandsForSetting(
              entry.setting.commandId,
            )}
            state={{
              isFlashing: flashedRowKeys.has(rowKey),
              isRecording:
                recordingCommand?.kind === "setting" &&
                recordingCommand.commandId === entry.setting.commandId,
              recordingError:
                recordingError?.targetKey === targetKey
                  ? recordingError
                  : null,
              disabled,
            }}
            capabilities={capabilities}
            actions={actions}
          />
        );
      })}

      {draftRows.map((draft) => {
        const rowKey = draftSystemShortcutRowKey(draft.id);
        const targetKey = systemRecordingTargetKey({
          kind: "draft",
          draftId: draft.id,
        });
        return (
          <SystemShortcutDraftRow
            key={draft.id}
            draft={draft}
            availableCommands={availableCommandsForDraft()}
            state={{
              isFlashing: flashedRowKeys.has(rowKey),
              isRecording:
                recordingCommand?.kind === "draft" &&
                recordingCommand.draftId === draft.id,
              recordingError:
                recordingError?.targetKey === targetKey
                  ? recordingError
                  : null,
              disabled,
            }}
            capabilities={capabilities}
            actions={actions}
          />
        );
      })}

      {draftRows.length === 0 && entries.length === 0 && (
        <div className="px-4 py-3 text-sm text-muted-foreground">
          {t("settings.shortcuts.system.empty", {
            defaultValue: "No system keybinds configured.",
          })}
        </div>
      )}
      <div className="border-t border-border/70 bg-background/20">
        <Button
          type="button"
          variant="ghost"
          className="w-full justify-center rounded-none border-0 text-muted-foreground"
          disabled={disabled || !canAddDraft}
          onClick={actions.addDraft}
        >
          <Plus className="h-4 w-4" />
          {t("settings.shortcuts.system.addKeybind", {
            defaultValue: "Add keybind",
          })}
        </Button>
      </div>
    </div>
  );
}
