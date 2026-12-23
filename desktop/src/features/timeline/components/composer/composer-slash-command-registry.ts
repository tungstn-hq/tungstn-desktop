import {
  BanUserSlashCommand,
  GifSlashCommand,
  IgnoreSlashCommand,
  JoinRoomSlashCommand,
  KickUserSlashCommand,
  LeaveRoomSlashCommand,
  MeSlashCommand,
  UnignoreSlashCommand,
} from "./composer-slash-command-implementations";
import type { SlashCommand, SlashCommandRegistry } from "./composer-slash-command-types";

export class StaticSlashCommandRegistry implements SlashCommandRegistry {
  private readonly commands: readonly SlashCommand[];

  constructor(commands: readonly SlashCommand[]) {
    this.commands = commands;
  }

  list(): readonly SlashCommand[] {
    return this.commands;
  }

  get(name: string): SlashCommand | null {
    const normalizedName = name.toLowerCase();
    return this.commands.find((command) => command.name === normalizedName) ?? null;
  }
}

export const defaultSlashCommands = [
  new BanUserSlashCommand(),
  new GifSlashCommand(),
  new IgnoreSlashCommand(),
  new JoinRoomSlashCommand(),
  new KickUserSlashCommand(),
  new LeaveRoomSlashCommand(),
  new MeSlashCommand(),
  new UnignoreSlashCommand(),
] as const;

export const defaultSlashCommandRegistry = new StaticSlashCommandRegistry(defaultSlashCommands);
