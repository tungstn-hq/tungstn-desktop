import type { CommandId } from "./ids";

export type CommandDomain =
  | "commandPalette"
  | "dialog"
  | "voice"
  | "soundboard"
  | "room"
  | "composer"
  | "settings";
export type CommandSource = "external" | "keyboard" | "ui" | "menu" | "command-palette";
export type CommandPhase = "pressed" | "released";

export interface CommandContext {
  source: CommandSource;
  activeRoomId: string | null;
  target: EventTarget | null;
  phase?: CommandPhase;
}

export interface AppCommand {
  id: CommandId;
  title: string;
  domain: CommandDomain;
  keywords?: readonly string[];
  allowInEditable?: boolean;
  hidden?: boolean;
  shortcutBehavior?: "instant" | "hold";
  canRun?: (ctx: CommandContext) => boolean;
  run: (ctx: CommandContext) => void | Promise<void>;
}
