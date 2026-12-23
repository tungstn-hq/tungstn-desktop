import { translateCommandTitle } from "@/core/commands/command-title";
import { Check, ChevronsUpDown } from "lucide-react";
import { useState } from "react";
import { Command } from "cmdk";
import { Button } from "@/components/ui/button";
import { KeyboardShortcut } from "@/components/ui/keyboard-shortcut";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import type { CommandId } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import { cn } from "@/lib/utils";
import { useTranslation } from "react-i18next";

export const UNASSIGNED_ACTION_VALUE = "__unassigned__";

const domainLabels: Record<string, string> = {
  commandPalette: "Command Palette",
  dialog: "Dialogs",
  composer: "Composer",
  room: "Rooms",
  settings: "Settings",
  soundboard: "Soundboard",
  voice: "Voice",
};

export function commandDomainLabel(domain: string): string {
  return domainLabels[domain] ?? domain;
}

interface ActionComboboxProps {
  value: CommandId | typeof UNASSIGNED_ACTION_VALUE | null;
  commands: AppCommand[];
  allowUnassigned?: boolean;
  disabled?: boolean;
  onValueChange: (value: CommandId | typeof UNASSIGNED_ACTION_VALUE) => void;
}

interface ActionComboboxOption {
  value: CommandId | typeof UNASSIGNED_ACTION_VALUE;
  label: string;
  domain?: string;
}

export function ActionCombobox({
  value,
  commands,
  allowUnassigned = false,
  disabled = false,
  onValueChange,
}: ActionComboboxProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const unassignedOption: ActionComboboxOption = {
    value: UNASSIGNED_ACTION_VALUE,
    label: t("settings.shortcuts.system.unassigned", { defaultValue: "Unassigned" }),
  };
  const options: ActionComboboxOption[] = [
    ...(allowUnassigned ? [unassignedOption] : []),
    ...commands.map((command) => ({
      value: command.id,
      label: translateCommandTitle(t, command),
      domain: commandDomainLabel(command.domain),
    })),
  ];
  const selectedOption = options.find((option) => option.value === value) ?? null;
  const selectedLabel = selectedOption?.label ?? unassignedOption.label;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          disabled={disabled}
          className="h-10 w-full justify-between gap-2 px-3 font-normal"
        >
          <span className="truncate">{selectedLabel}</span>
          <ChevronsUpDown className="size-4 shrink-0 opacity-50" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="w-(--radix-popover-trigger-width) p-0"
      >
        <Command className="overflow-hidden rounded-xl bg-popover">
          <Command.Input
            className="h-10 w-full border-b border-border bg-transparent px-3 text-sm outline-none placeholder:text-muted-foreground"
            placeholder={t("settings.shortcuts.system.searchActions", { defaultValue: "Search actions" })}
          />
          <Command.List className="max-h-72 overflow-y-auto p-1">
            <Command.Empty className="px-3 py-8 text-center text-sm text-muted-foreground">
              {t("settings.shortcuts.system.noActionsFound", { defaultValue: "No actions found." })}
            </Command.Empty>
            {options.map((option) => {
              const selected = option.value === selectedOption?.value;
              return (
                <Command.Item
                  key={option.value}
                  value={`${option.label} ${option.domain ?? ""}`}
                  onSelect={() => {
                    onValueChange(option.value);
                    setOpen(false);
                  }}
                  className="flex cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-sm text-foreground outline-none data-[selected=true]:bg-accent data-[selected=true]:text-accent-foreground"
                >
                  <Check
                    className={cn("size-4 shrink-0", selected ? "opacity-100" : "opacity-0")}
                    aria-hidden="true"
                  />
                  <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_6.75rem] items-center gap-3">
                    <span className="truncate">{option.label}</span>
                    {option.domain && (
                      <span className="text-right text-xs text-muted-foreground">
                        {option.domain}
                      </span>
                    )}
                  </span>
                </Command.Item>
              );
            })}
          </Command.List>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

interface SystemKeybindRecorderProps {
  preferredTrigger: string | null;
  isRecording: boolean;
  isInvalid: boolean;
  disabled: boolean;
  onRecord: () => void;
}

export function SystemKeybindRecorder({
  preferredTrigger,
  isRecording,
  isInvalid,
  disabled,
  onRecord,
}: SystemKeybindRecorderProps) {
  const { t } = useTranslation();

  return (
    <div className="min-w-0">
      <div
        className={cn(
          "flex h-10 min-w-0 items-center justify-between gap-2 rounded-md border border-input bg-input/30 px-3 py-0.5 transition-[border-color,box-shadow,background-color]",
          isRecording &&
            "border-destructive/70 bg-destructive/5 ring-3 ring-destructive/20",
          isInvalid &&
            "animate-shake border-destructive bg-destructive/10 ring-3 ring-destructive/25",
        )}
      >
        {preferredTrigger ? (
          <KeyboardShortcut shortcut={preferredTrigger} className="min-w-0" />
        ) : (
          <span className="truncate text-sm text-muted-foreground">
            {t("settings.shortcuts.system.noKeybindSet", { defaultValue: "No Keybind Set" })}
          </span>
        )}
        <Button
          type="button"
          size="sm"
          variant={isRecording ? "default" : "secondary"}
          disabled={disabled}
          onClick={onRecord}
        >
          {isRecording
            ? t("settings.shortcuts.keyboard.pressKeys", { defaultValue: "Press keys" })
            : t("settings.shortcuts.system.recordKeybind", {
                defaultValue: "Record Keybind",
              })}
        </Button>
      </div>
    </div>
  );
}

interface SystemKeybindDisplayProps {
  preferredTrigger: string | null;
}

export function SystemKeybindDisplay({ preferredTrigger }: SystemKeybindDisplayProps) {
  const { t } = useTranslation();

  return (
    <div className="min-w-0">
      <div className="flex h-10 min-w-0 items-center rounded-md border border-input bg-input/30 px-3 py-0.5">
        {preferredTrigger ? (
          <KeyboardShortcut shortcut={preferredTrigger} className="min-w-0" />
        ) : (
          <span className="truncate text-sm text-muted-foreground">
            {t("settings.shortcuts.system.noKeybindSet", {
              defaultValue: "No Keybind Set",
            })}
          </span>
        )}
      </div>
    </div>
  );
}
