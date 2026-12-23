import { registerCommands } from "@/core/commands/registry";
import type { AppCommand } from "@/core/commands/types";
import { roomListCommands } from "@/features/room-list/commands";
import { settingsCommands } from "@/features/settings/commands";
import { shellCommands } from "@/features/shell/commands";
import { soundboardCommands } from "@/features/soundboard/commands";
import { timelineCommands } from "@/features/timeline/commands";
import { voiceCommands } from "@/features/voice/commands";

export const registeredCommands: readonly AppCommand[] = [
  ...roomListCommands,
  ...settingsCommands,
  ...shellCommands,
  ...soundboardCommands,
  ...timelineCommands,
  ...voiceCommands,
];

export function registerAppCommands(): void {
  registerCommands(registeredCommands);
}
