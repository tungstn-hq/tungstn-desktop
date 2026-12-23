import { translateCommandTitle } from "@/core/commands/command-title";
import type { RoomSummary } from "@/core/types";
import type { TFunction } from "i18next";
import type { AppCommand } from "@/core/commands/types";
import {
  translateSettingTitle,
  translateSettingsSectionLabel,
  type SettingDefinition,
  type SettingsSectionDefinition,
  type ToggleSettingDefinition,
} from "@/features/settings";
import type { CommandPaletteSearchItem } from "./command-palette-search";

const domainLabels: Record<AppCommand["domain"], string> = {
  commandPalette: "Command Palette",
  dialog: "Dialogs",
  composer: "Composer",
  room: "Rooms",
  settings: "Settings",
  soundboard: "Soundboard",
  voice: "Voice",
};

export interface CommandSearchResult extends CommandPaletteSearchItem {
  command: AppCommand;
  id: string;
  kind: "command";
}

export interface RouteSettingSearchResult extends CommandPaletteSearchItem {
  id: string;
  kind: "route-setting";
  setting: SettingDefinition;
}

export interface ToggleSettingSearchResult extends CommandPaletteSearchItem {
  id: string;
  kind: "toggle-setting";
  setting: ToggleSettingDefinition;
}

export interface ConversationSearchResult extends CommandPaletteSearchItem {
  id: string;
  kind: "conversation";
  room: RoomSummary;
}

export type CommandPaletteResult =
  | ConversationSearchResult
  | CommandSearchResult
  | RouteSettingSearchResult
  | ToggleSettingSearchResult;

export function buildCommandPaletteResults(
  t: TFunction,
  commands: readonly AppCommand[],
  registeredSettings: readonly SettingDefinition[],
  sectionsById: ReadonlyMap<string, SettingsSectionDefinition>,
): CommandPaletteResult[] {
  return [
    ...commands.map((command): CommandSearchResult => ({
      aliases: command.keywords ?? [],
      category: domainLabels[command.domain],
      command,
      id: `command:${command.id}`,
      kind: "command",
      title: translateCommandTitle(t, command),
    })),
    ...registeredSettings.flatMap((setting): CommandPaletteResult[] => {
      const section = sectionsById.get(setting.sectionId);
      if (!section) return [];

      const shared = {
        aliases: ["Settings", ...setting.keywords],
        category: translateSettingsSectionLabel(t, section),
        id: `setting:${setting.id}`,
        title: translateSettingTitle(t, setting),
      };
      return setting.kind === "toggle" && setting.paletteMode === "toggle"
        ? [{ ...shared, kind: "toggle-setting", setting }]
        : [{ ...shared, kind: "route-setting", setting }];
    }),
  ];
}
