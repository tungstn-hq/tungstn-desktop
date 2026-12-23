import type { AppCommand } from "@/core/commands/types";
import { closeSettingsCommand } from "./close-settings-command";
import { openSettingsCommand } from "./open-settings-command";

export const settingsCommands: AppCommand[] = [
  openSettingsCommand,
  closeSettingsCommand,
];
