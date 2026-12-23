export {
  defaultSlashCommandController,
  isIgnoredUserCommandValue,
  SlashCommandComposerController,
  type SlashCommandComposerEdit,
  type SlashCommandParameterAdvance,
  type SlashCommandTextRange,
} from "./composer-slash-command-controller";
export {
  BanUserSlashCommand,
  GifSlashCommand,
  IgnoreSlashCommand,
  JoinRoomSlashCommand,
  KickUserSlashCommand,
  LeaveRoomSlashCommand,
  MeSlashCommand,
  UnignoreSlashCommand,
} from "./composer-slash-command-implementations";
export {
  FreeTextSlashCommandParameter,
  MatrixRoomAddressSlashCommandParameter,
  MatrixUserIdSlashCommandParameter,
  MATRIX_ROOM_ADDRESS_PATTERN,
  MATRIX_USER_ID_PATTERN,
  NumberSlashCommandParameter,
} from "./composer-slash-command-parameters";
export {
  defaultSlashCommandRegistry,
  defaultSlashCommands,
  StaticSlashCommandRegistry,
} from "./composer-slash-command-registry";
export type {
  ComposerBanUserSlashCommand,
  ComposerGifSlashCommand,
  ComposerIgnoredUserSlashCommand,
  ComposerJoinRoomSlashCommand,
  ComposerKickUserSlashCommand,
  ComposerLeaveRoomSlashCommand,
  ComposerMeSlashCommand,
  ComposerSlashCommand,
  SlashCommand,
  SlashCommandBehavior,
  SlashCommandDraft,
  SlashCommandExecutionContext,
  SlashCommandExecutionResult,
  SlashCommandParameter,
  SlashCommandParameterAutocomplete,
  SlashCommandParameterDraft,
  SlashCommandParameterType,
  SlashCommandParameterValidation,
  SlashCommandParseOutcome,
  SlashCommandRegistry,
  SlashCommandRequiredPermission,
} from "./composer-slash-command-types";

import {
  defaultSlashCommandController,
  isIgnoredUserCommandValue,
} from "./composer-slash-command-controller";
import { defaultSlashCommandRegistry } from "./composer-slash-command-registry";
import type {
  ComposerIgnoredUserSlashCommand,
  SlashCommand,
  SlashCommandDraft,
  SlashCommandParseOutcome,
} from "./composer-slash-command-types";

export const SLASH_COMMANDS = defaultSlashCommandRegistry.list();

export function getSlashCommandDefinition(name: string): SlashCommand | null {
  return defaultSlashCommandController.getCommand(name);
}

export function formatSlashCommandUsage(command: SlashCommand): string {
  return defaultSlashCommandController.formatUsage(command);
}

export function getSlashCommandDraft(value: string): SlashCommandDraft | null {
  return defaultSlashCommandController.getDraft(value);
}

export function parseSlashCommand(value: string): SlashCommandParseOutcome | null {
  return defaultSlashCommandController.parse(value);
}

export function parseIgnoredUserSlashCommand(
  value: string,
): ComposerIgnoredUserSlashCommand | null {
  const parsed = defaultSlashCommandController.parse(value);
  if (!parsed?.ok || !isIgnoredUserCommandValue(parsed.value)) return null;
  return parsed.value;
}

export function getIgnoredUserSlashCommandValidationMessage(value: string): string | null {
  const draft = defaultSlashCommandController.getDraft(value);
  if (draft?.command.behavior !== "execute") return null;

  const parsed = draft.command.parse(draft);
  return parsed.ok ? null : parsed.message;
}

export function isIgnoredUserSlashCommandCandidate(value: string): boolean {
  const draft = defaultSlashCommandController.getDraft(value.trim());
  return draft?.command.behavior === "execute";
}
