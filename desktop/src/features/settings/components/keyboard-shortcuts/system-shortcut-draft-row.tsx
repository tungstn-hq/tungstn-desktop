import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import type { CommandId } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import type { DraftSystemShortcutRow } from "@/features/settings/model/system-shortcut-settings";
import {
  systemShortcutTriggerIsMouse,
} from "@/features/settings/model/system-shortcut-settings";
import { linuxUsesNativeMouseShortcutBackend } from "@/features/settings/model/system-shortcut-platform";
import { useTranslation } from "react-i18next";
import {
  ActionCombobox,
  SystemKeybindDisplay,
  SystemKeybindRecorder,
  UNASSIGNED_ACTION_VALUE,
} from "./shortcut-row-controls";
import {
  ShortcutRow,
  ShortcutRowMain,
  ShortcutRowMeta,
} from "./shortcut-row-layout";
import type {
  SystemShortcutRowsActions,
  SystemShortcutRowsCapabilities,
} from "./system-shortcut-row-model";
import type { SystemShortcutRecordingError } from "./system-shortcut-recording";

interface SystemShortcutDraftRowState {
  isFlashing: boolean;
  isRecording: boolean;
  recordingError: SystemShortcutRecordingError | null;
  disabled: boolean;
}

interface SystemShortcutDraftRowProps {
  draft: DraftSystemShortcutRow;
  availableCommands: AppCommand[];
  state: SystemShortcutDraftRowState;
  capabilities: Pick<
    SystemShortcutRowsCapabilities,
    "linuxDesktopKind" | "usesDesktopShortcutDialog" | "usesWaylandPortalUi"
  >;
  actions: Pick<
    SystemShortcutRowsActions,
    "commitDraft" | "removeDraft" | "startRecording" | "updateDraft"
  >;
}

export function SystemShortcutDraftRow({
  draft,
  availableCommands,
  state,
  capabilities,
  actions,
}: SystemShortcutDraftRowProps) {
  const { t } = useTranslation();
  const { isFlashing, isRecording, recordingError, disabled } = state;
  const {
    linuxDesktopKind,
    usesDesktopShortcutDialog,
    usesWaylandPortalUi,
  } = capabilities;
  const { commitDraft, removeDraft, startRecording, updateDraft } = actions;
  const usesNativeMouseRecorder =
    usesWaylandPortalUi &&
    linuxUsesNativeMouseShortcutBackend(linuxDesktopKind) &&
    systemShortcutTriggerIsMouse(draft.preferredTrigger);
  const usesDesktopDialogForRow =
    usesDesktopShortcutDialog && !usesNativeMouseRecorder;

  return (
    <ShortcutRow
      key={draft.id}
      isFlashing={isFlashing}
    >
      <ShortcutRowMain variant="system">
        <ActionCombobox
          value={draft.commandId ?? UNASSIGNED_ACTION_VALUE}
          commands={availableCommands}
          allowUnassigned
          disabled={disabled}
          onValueChange={(value) => {
            if (value === UNASSIGNED_ACTION_VALUE) {
              updateDraft(draft.id, {
                commandId: null,
              });
              return;
            }
            void commitDraft(draft, value as CommandId);
          }}
        />

        {usesDesktopDialogForRow ? (
          <SystemKeybindDisplay preferredTrigger={null} />
        ) : (
          <SystemKeybindRecorder
            preferredTrigger={draft.preferredTrigger}
            isRecording={isRecording}
            isInvalid={recordingError?.reason === "duplicate"}
            disabled={disabled}
            onRecord={() => {
              startRecording({
                kind: "draft",
                draftId: draft.id,
              });
            }}
          />
        )}

        <div className="flex items-center gap-3 xl:contents">
          <Button
            type="button"
            size="icon"
            variant="destructive-ghost"
            aria-label={t("settings.shortcuts.system.removeUnassigned", {
              defaultValue: "Remove unassigned system keybind",
            })}
            disabled={disabled}
            onClick={() => removeDraft(draft.id)}
          >
            <Trash2 className="h-4 w-4" />
          </Button>
          <Switch
            checked={draft.enabled}
            disabled={disabled}
            aria-label={t("settings.shortcuts.system.enableUnassigned", {
              defaultValue: "Enable unassigned system keybind",
            })}
            onCheckedChange={(enabled) => updateDraft(draft.id, { enabled })}
          />
        </div>
      </ShortcutRowMain>
      {(recordingError || !draft.commandId) && (
        <ShortcutRowMeta variant="system">
          {!draft.commandId ? (
            <div className="text-muted-foreground">
              {t("settings.shortcuts.system.unassignedHint", {
                defaultValue:
                  "This action doesn't do anything. Choose one from the dropdown.",
              })}
            </div>
          ) : (
            <div />
          )}
          {recordingError ? (
            <div className="text-destructive">{recordingError.message}</div>
          ) : null}
        </ShortcutRowMeta>
      )}
    </ShortcutRow>
  );
}
