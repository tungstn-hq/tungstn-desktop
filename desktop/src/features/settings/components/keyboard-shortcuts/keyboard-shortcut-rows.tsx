import { translateCommandTitle } from "@/core/commands/command-title";
import { Plus, RotateCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { KeyboardShortcut } from "@/components/ui/keyboard-shortcut";
import type { CommandId } from "@/core/commands/ids";
import { useTranslation } from "react-i18next";
import type {
  KeyboardShortcutRowsActions,
  KeyboardShortcutRowsModel,
  KeyboardShortcutRowsState,
} from "./keyboard-shortcut-row-model";
import {
  ActionCombobox,
  commandDomainLabel,
  SystemKeybindRecorder,
  UNASSIGNED_ACTION_VALUE,
} from "./shortcut-row-controls";
import {
  draftKeyboardShortcutRowKey,
  keyboardShortcutRowKey,
  ShortcutRow,
  ShortcutRowMain,
  ShortcutRowMeta,
  ShortcutRowsHeader,
} from "./shortcut-row-layout";

export type { RecordingKeyboardShortcutTarget } from "./keyboard-shortcut-recording";

interface KeyboardShortcutRowsProps {
  model: KeyboardShortcutRowsModel;
  state: KeyboardShortcutRowsState;
  actions: KeyboardShortcutRowsActions;
}

export function KeyboardShortcutRows({
  model,
  state,
  actions,
}: KeyboardShortcutRowsProps) {
  const { t } = useTranslation();
  const {
    entries,
    draftRows,
    customShortcuts,
    keyboardActionCommands,
    configuredCommandIds,
    draftCommandIds,
  } = model;
  const {
    flashedRowKeys,
    recordingShortcut,
    disabled,
    canAddDraft,
  } = state;

  return (
    <div className="overflow-hidden rounded-xl border border-border/70 bg-card" data-settings-group>
      <ShortcutRowsHeader
        variant="keyboard"
        actionLabel={t("settings.shortcuts.columns.action", {
          defaultValue: "Action",
        })}
        keybindLabel={t("settings.shortcuts.columns.keybind", {
          defaultValue: "Keybind",
        })}
      />
      {entries.map(({ binding, command, defaultBinding }) => {
        const isCustom = customShortcuts[binding.command] !== undefined;
        const rowKey = keyboardShortcutRowKey(binding.command);
        const isRecording =
          recordingShortcut?.kind === "setting" &&
          recordingShortcut.commandId === binding.command;
        const availableCommands = keyboardActionCommands.filter(
          (action) =>
            action.id === binding.command ||
            (!configuredCommandIds.has(action.id) &&
              !draftCommandIds.has(action.id)),
        );
        return (
          <ShortcutRow
            key={`${binding.scope}:${binding.command}`}
            isFlashing={flashedRowKeys.has(rowKey)}
          >
            <ShortcutRowMain variant="keyboard">
              <ActionCombobox
                value={binding.command}
                commands={availableCommands}
                disabled={disabled}
                onValueChange={(value) => {
                  if (value === binding.command) return;
                  void actions.updateShortcutAction(
                    binding.command,
                    value as CommandId,
                    binding.keys,
                  );
                }}
              />

              <SystemKeybindRecorder
                preferredTrigger={binding.keys}
                isRecording={isRecording}
                isInvalid={false}
                disabled={disabled}
                onRecord={() => {
                  actions.startRecording({
                    kind: "setting",
                    commandId: binding.command,
                  });
                }}
              />

              <div className="flex items-center gap-3 xl:contents">
                <Button
                  type="button"
                  size="icon"
                  variant="destructive-ghost"
                  aria-label={t(
                    "settings.shortcuts.keyboard.removeCommandShortcut",
                    {
                      defaultValue: "Remove {{command}} shortcut",
                      command: translateCommandTitle(t, command),
                    },
                  )}
                  disabled={disabled}
                  onClick={() => {
                    void actions.removeShortcut(binding.command);
                  }}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
                {defaultBinding && isCustom ? (
                  <Button
                    type="button"
                    size="icon"
                    variant="ghost"
                    aria-label={t(
                      "settings.shortcuts.keyboard.resetCommandShortcut",
                      {
                        defaultValue: "Reset {{command}} shortcut",
                        command: translateCommandTitle(t, command),
                      },
                    )}
                    disabled={disabled}
                    onClick={() => {
                      void actions.resetShortcut(binding.command);
                    }}
                  >
                    <RotateCcw className="h-4 w-4" />
                  </Button>
                ) : (
                  <div className="w-9" />
                )}
              </div>
            </ShortcutRowMain>
            <ShortcutRowMeta variant="keyboard">
              <div className="text-muted-foreground">
                {commandDomainLabel(command.domain)}
                {defaultBinding && isCustom
                  ? t("settings.shortcuts.keyboard.defaultPrefix", {
                      defaultValue: " · default ",
                    })
                  : ""}
                {defaultBinding && isCustom ? (
                  <KeyboardShortcut
                    shortcut={defaultBinding.keys}
                    className="ml-1 inline-flex align-middle"
                  />
                ) : null}
              </div>
            </ShortcutRowMeta>
          </ShortcutRow>
        );
      })}
      {draftRows.map((draft) => {
        const rowKey = draftKeyboardShortcutRowKey(draft.id);
        const isRecording =
          recordingShortcut?.kind === "draft" &&
          recordingShortcut.draftId === draft.id;
        const availableCommands = keyboardActionCommands.filter(
          (command) =>
            !configuredCommandIds.has(command.id) &&
            (command.id === draft.commandId ||
              !draftCommandIds.has(command.id)),
        );
        return (
          <ShortcutRow
            key={draft.id}
            isFlashing={flashedRowKeys.has(rowKey)}
          >
            <ShortcutRowMain variant="keyboard">
              <ActionCombobox
                value={draft.commandId ?? UNASSIGNED_ACTION_VALUE}
                commands={availableCommands}
                allowUnassigned
                disabled={disabled}
                onValueChange={(value) => {
                  if (value === UNASSIGNED_ACTION_VALUE) {
                    actions.updateDraft(draft.id, {
                      commandId: null,
                    });
                    return;
                  }
                  void actions.commitDraft(draft, value as CommandId);
                }}
              />

              <SystemKeybindRecorder
                preferredTrigger={draft.keys}
                isRecording={isRecording}
                isInvalid={false}
                disabled={disabled}
                onRecord={() => {
                  actions.startRecording({
                    kind: "draft",
                    draftId: draft.id,
                  });
                }}
              />

              <div className="flex items-center gap-3 xl:contents">
                <Button
                  type="button"
                  size="icon"
                  variant="destructive-ghost"
                  aria-label={t(
                    "settings.shortcuts.keyboard.removeUnassigned",
                    {
                      defaultValue: "Remove unassigned shortcut",
                    },
                  )}
                  disabled={disabled}
                  onClick={() => actions.removeDraft(draft.id)}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
                <div className="w-9" />
              </div>
            </ShortcutRowMain>
            {!draft.commandId ? (
              <ShortcutRowMeta variant="keyboard">
                <div className="text-muted-foreground">
                  {t("settings.shortcuts.keyboard.unassignedHint", {
                    defaultValue: "Choose an action and record a keybind.",
                  })}
                </div>
              </ShortcutRowMeta>
            ) : null}
          </ShortcutRow>
        );
      })}
      {draftRows.length === 0 && entries.length === 0 && (
        <div className="px-4 py-3 text-sm text-muted-foreground">
          {t("settings.shortcuts.keyboard.empty", {
            defaultValue: "No keyboard shortcuts configured.",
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
          {t("settings.shortcuts.keyboard.addKeybind", {
            defaultValue: "Add keybind",
          })}
        </Button>
      </div>
    </div>
  );
}
