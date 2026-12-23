import { useMemo } from "react";
import { getRegisteredCommands } from "@/core/commands/registry";
import { dispatchCommand } from "@/core/commands/dispatch";
import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  getSettingsCategories,
  useRegisteredSettings,
  type SettingDefinition,
} from "@/features/settings";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useShellStore } from "../state/shell-store";
import { CommandPaletteContent } from "./command-palette-content";

export function getCommandPaletteItems(activeRoomId: string | null): AppCommand[] {
  const ctx = { source: "command-palette" as const, activeRoomId, target: null };
  return getRegisteredCommands()
    .filter((command) => !command.hidden)
    .filter((command) =>
      command.id !== commandIds.commandPaletteToggle
      && command.id !== commandIds.dialogClose)
    .filter((command) => command.canRun ? command.canRun(ctx) : true)
    .sort((a, b) => {
      const domain = a.domain.localeCompare(b.domain);
      if (domain !== 0) return domain;
      return a.title.localeCompare(b.title);
    });
}

export function CommandPalette() {
  const open = useShellStore((state) => state.commandPaletteOpen);
  const close = useShellStore((state) => state.closeCommandPalette);
  const openSettings = useShellStore((state) => state.openSettings);
  const activeClientId = useClientStore((state) => state.activeClientId);
  const activeRoomId = useRoomStore((state) => state.activeRoomId);
  const commands = useMemo(() => getCommandPaletteItems(activeRoomId), [activeRoomId]);
  const registeredSettings = useRegisteredSettings();
  const sectionsById = useMemo(
    () => new Map(
      getSettingsCategories(false)
        .flatMap((category) => category.sections)
        .map((section) => [section.id, section]),
    ),
    [],
  );

  const runCommand = (command: AppCommand) => {
    if (command.id !== commandIds.showKeyboardShortcuts) close();
    void dispatchCommand(command.id, {
      source: "command-palette",
      activeRoomId,
      target: null,
    });
  };

  const openSetting = (setting: SettingDefinition) => {
    close();
    openSettings(setting.sectionId, setting.id);
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => { if (!nextOpen) close(); }}>
      <DialogContent
        className="flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] max-w-xl flex-col overflow-hidden p-0"
        closeButtonClassName="top-2.5"
        data-shortcut-scope="modal"
        onCloseAutoFocus={event => {
          const shell = useShellStore.getState();
          if (shell.shortcutOverviewOpen) event.preventDefault();
        }}
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <DialogDescription className="sr-only">
          Search and run available commands or open application settings.
        </DialogDescription>
        <CommandPaletteContent
          activeClientId={activeClientId}
          commands={commands}
          registeredSettings={registeredSettings}
          sectionsById={sectionsById}
          onOpenSetting={openSetting}
          onRunCommand={runCommand}
        />
      </DialogContent>
    </Dialog>
  );
}
