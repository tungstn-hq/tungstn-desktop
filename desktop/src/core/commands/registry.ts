import type { CommandId } from "./ids";
import type { AppCommand } from "./types";

export const commandRegistry = new Map<CommandId, AppCommand>();

export function registerCommands(commands: readonly AppCommand[]): void {
  const commandIds = new Set<CommandId>();

  for (const command of commands) {
    if (commandIds.has(command.id)) {
      throw new Error(`Duplicate command id: ${command.id}`);
    }
    commandIds.add(command.id);
    commandRegistry.set(command.id, command);
  }
}

export function getCommand(id: CommandId): AppCommand | undefined {
  return commandRegistry.get(id);
}

export function getRegisteredCommands(): AppCommand[] {
  return [...commandRegistry.values()];
}
