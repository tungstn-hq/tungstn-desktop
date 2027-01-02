export {
  defaultSlashCommandController,
  SlashCommandComposerController,
  type SlashCommandComposerEdit,
} from "./composer-slash-command-controller";
export {
  FreeTextSlashCommandParameter,
} from "./composer-slash-command-parameters";
export {
  defaultSlashCommands,
  StaticSlashCommandRegistry,
} from "./composer-slash-command-registry";
export type {
  ComposerIgnoredUserSlashCommand,
  SlashCommand,
  SlashCommandDraft,
  SlashCommandExecutionResult,
  SlashCommandParameterDraft,
  SlashCommandParseOutcome,
} from "./composer-slash-command-types";

import {
  defaultSlashCommandController,
  isIgnoredUserCommandValue,
} from "./composer-slash-command-controller";
import type {
  ComposerIgnoredUserSlashCommand,
  SlashCommand,
  SlashCommandDraft,
  SlashCommandParseOutcome,
} from "./composer-slash-command-types";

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

export function isIgnoredUserSlashCommandCandidate(value: string): boolean {
  const draft = defaultSlashCommandController.getDraft(value.trim());
  return draft?.command.behavior === "execute";
}
