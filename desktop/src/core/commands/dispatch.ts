import type { CommandId } from "./ids";
import { getCommand } from "./registry";
import type { CommandContext } from "./types";

export function canDispatchCommand(id: CommandId, ctx: CommandContext): boolean {
  const command = getCommand(id);
  if (!command) return false;
  return command.canRun ? command.canRun(ctx) : true;
}

export async function dispatchCommand(id: CommandId, ctx: CommandContext): Promise<boolean> {
  const command = getCommand(id);
  if (!command) return false;
  if (command.canRun && !command.canRun(ctx)) return false;

  await command.run(ctx);
  return true;
}
