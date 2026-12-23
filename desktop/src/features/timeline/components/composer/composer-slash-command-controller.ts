import type { Permissions } from "@/core/types";
import { defaultSlashCommandRegistry } from "./composer-slash-command-registry";
import type {
  ComposerIgnoredUserSlashCommand,
  ComposerSlashCommand,
  SlashCommand,
  SlashCommandDraft,
  SlashCommandParameter,
  SlashCommandParameterAutocomplete,
  SlashCommandParameterDraft,
  SlashCommandParseOutcome,
  SlashCommandRegistry,
} from "./composer-slash-command-types";

export interface SlashCommandTextRange {
  start: number;
  end: number;
}

export interface SlashCommandComposerEdit {
  value: string;
  cursorPosition: number;
  selection: SlashCommandTextRange;
  targetParameterId: string | null;
  autocomplete: SlashCommandParameterAutocomplete | null;
}

export type SlashCommandParameterAdvance =
  | { action: "edit"; edit: SlashCommandComposerEdit }
  | {
    action: "select";
    cursorPosition: number;
    selection: SlashCommandTextRange;
    targetParameterId: string | null;
    autocomplete: SlashCommandParameterAutocomplete | null;
  }
  | { action: "submit" };

export class SlashCommandComposerController {
  constructor(private readonly registry: SlashCommandRegistry = defaultSlashCommandRegistry) {}

  listCommands(): readonly SlashCommand[] {
    return this.registry.list();
  }

  getCommand(name: string): SlashCommand | null {
    return this.registry.get(name);
  }

  formatUsage(command: SlashCommand): string {
    if (command.parameters.length === 0) return `/${command.name}`;

    const parameters = command.parameters
      .map((parameter) => (parameter.required ? parameter.label : `[${parameter.label}]`))
      .join(" ");
    return `/${command.name} ${parameters}`;
  }

  getDraft(value: string): SlashCommandDraft | null {
    const match = value.match(/^\/([A-Za-z][A-Za-z0-9_-]*)/);
    const commandName = match?.[1]?.toLowerCase();
    if (!commandName) return null;

    const command = this.registry.get(commandName);
    if (!command) return null;

    const commandEnd = 1 + commandName.length;
    const nextChar = value[commandEnd];
    if (nextChar && !/\s/.test(nextChar)) return null;

    const parsedParameters = this.parseParameterDrafts(command, value, commandEnd);
    return {
      command,
      commandStart: 0,
      commandEnd,
      ...parsedParameters,
    };
  }

  parse(value: string): SlashCommandParseOutcome | null {
    const draft = this.getDraft(value.trim());
    if (!draft) return null;
    return draft.command.parse(draft);
  }

  completeCommand(
    value: string,
    range: SlashCommandTextRange,
    commandName: string,
  ): SlashCommandComposerEdit | null {
    const command = this.registry.get(commandName);
    if (!command) return null;

    const firstParameter = command.parameters[0] ?? null;
    const insertion = firstParameter
      ? `/${command.name} ${firstParameter.initialText}`
      : `/${command.name} `;
    const nextValue = `${value.slice(0, range.start)}${insertion}${value.slice(range.end)}`;
    const parameterStart = range.start + `/${command.name}`.length + (firstParameter ? 1 : 0);
    const parameterEnd = parameterStart + (firstParameter?.initialText.length ?? 0);
    const cursorPosition = firstParameter ? parameterEnd : range.start + insertion.length;

    return {
      value: nextValue,
      cursorPosition,
      selection: {
        start: cursorPosition,
        end: cursorPosition,
      },
      targetParameterId: firstParameter?.id ?? null,
      autocomplete: firstParameter?.autocomplete ?? null,
    };
  }

  completeTypedCommand(
    value: string,
    cursorPosition: number,
    permissions?: Permissions | null,
  ): SlashCommandComposerEdit | null {
    if (cursorPosition !== value.length) return null;

    const match = value.match(/^\/([A-Za-z][A-Za-z0-9_-]*)$/);
    const commandName = match?.[1];
    if (!commandName) return null;

    const command = this.registry.get(commandName);
    if (!command || command.parameters.length === 0) return null;
    if (command.requiredPermission && permissions && !permissions[command.requiredPermission]) {
      return null;
    }

    return this.completeCommand(value, { start: 0, end: value.length }, command.name);
  }

  updateParameter(
    value: string,
    parameterId: string,
    parameterValue: string,
    parameterCursorOffset: number,
  ): SlashCommandComposerEdit | null {
    const draft = this.getDraft(value);
    const parameterIndex = draft?.parameters.findIndex((candidate) => candidate.definition.id === parameterId) ?? -1;
    const parameter = parameterIndex >= 0 ? draft?.parameters[parameterIndex] : undefined;
    if (!draft || !parameter) return null;

    const trimmedParameterValue = parameterValue.trim();
    const hasNonEmptyLater = draft.parameters
      .slice(parameterIndex + 1)
      .some((candidate) => candidate.value.length > 0);
    if (trimmedParameterValue.length === 0 && hasNonEmptyLater) return null;

    const hasEmptyEarlier = draft.parameters
      .slice(0, parameterIndex)
      .some((candidate) => candidate.value.length === 0);
    if (trimmedParameterValue.length > 0 && hasEmptyEarlier) return null;

    const clampedOffset = Math.max(0, Math.min(parameterCursorOffset, parameterValue.length));
    const needsLeadingSeparator = parameterValue.length > 0
      && parameter.start > 0
      && !/\s/.test(value[parameter.start - 1] ?? "");
    const separator = needsLeadingSeparator ? " " : "";
    const nextValue = `${value.slice(0, parameter.start)}${separator}${parameterValue}${value.slice(parameter.end)}`;
    const nextCursor = parameter.start + separator.length + clampedOffset;

    return {
      value: nextValue,
      cursorPosition: nextCursor,
      selection: { start: nextCursor, end: nextCursor },
      targetParameterId: parameter.definition.id,
      autocomplete: parameter.definition.autocomplete,
    };
  }

  advanceParameter(value: string, cursorPosition: number): SlashCommandParameterAdvance | null {
    const draft = this.getDraft(value);
    if (!draft || draft.parameters.length === 0) return null;

    const currentIndex = draft.parameters.findIndex((parameter) => (
      cursorPosition >= parameter.start && cursorPosition <= parameter.end
    ));
    if (currentIndex >= 0) {
      const current = draft.parameters[currentIndex];
      if (!current) return null;
      if (!current.value) return this.focusParameter(value, draft, current);
      if (current.validation.state !== "valid") return this.focusParameter(value, draft, current);

      const next = draft.parameters[currentIndex + 1];
      return next ? this.focusParameter(value, draft, next) : { action: "submit" };
    }

    const next = draft.parameters.find((parameter) => (
      cursorPosition < parameter.start
      || cursorPosition <= parameter.end
      || (parameter.start === parameter.end && cursorPosition <= parameter.start)
    ));
    if (next) return this.focusParameter(value, draft, next);

    const firstInvalid = draft.parameters.find((parameter) => parameter.validation.state !== "valid");
    return firstInvalid ? this.focusParameter(value, draft, firstInvalid) : { action: "submit" };
  }

  private parseParameterDrafts(
    command: SlashCommand,
    value: string,
    commandEnd: number,
  ): Omit<SlashCommandDraft, "command" | "commandStart" | "commandEnd"> {
    const whitespaceMatch = value.slice(commandEnd).match(/^\s+/);
    const argumentStart = commandEnd + (whitespaceMatch?.[0].length ?? 0);
    let cursor = argumentStart;
    const parameters: SlashCommandParameterDraft[] = [];

    for (const definition of command.parameters) {
      if (definition.variadic) {
        const rest = value.slice(cursor);
        const leadingWhitespaceLength = rest.match(/^\s*/)?.[0].length ?? 0;
        const rawStart = cursor + leadingWhitespaceLength;
        const rawValue = value.slice(rawStart);
        const end = rawStart + rawValue.length;
        parameters.push(
          this.createParameterDraft(
            definition,
            rawValue,
            rawValue ? rawStart : value.length,
            rawValue ? end : value.length,
          ),
        );
        cursor = value.length;
        break;
      }

      const rest = value.slice(cursor);
      const leadingWhitespaceLength = rest.match(/^\s*/)?.[0].length ?? 0;
      const tokenStart = cursor + leadingWhitespaceLength;
      const tokenMatch = value.slice(tokenStart).match(/^\S+/);
      const token = tokenMatch?.[0] ?? "";
      const tokenEnd = tokenStart + token.length;

      parameters.push(
        this.createParameterDraft(
          definition,
          token,
          token ? tokenStart : value.length,
          token ? tokenEnd : value.length,
        ),
      );
      cursor = tokenEnd;
    }

    const unexpectedText = value.slice(cursor).trim();

    return {
      parameters,
      unexpectedText: unexpectedText.length > 0 ? unexpectedText : null,
    };
  }

  private createParameterDraft(
    definition: SlashCommandParameter,
    value: string,
    start: number,
    end: number,
  ): SlashCommandParameterDraft {
    return {
      definition,
      value,
      start,
      end,
      validation: definition.validate(value),
    };
  }

  private focusParameter(
    value: string,
    _draft: SlashCommandDraft,
    target: SlashCommandParameterDraft,
  ): SlashCommandParameterAdvance {
    if (!target.value) {
      const needsSeparator = target.start > 0 && !/\s/.test(value[target.start - 1] ?? "");
      if (needsSeparator || target.definition.initialText) {
        const insertion = `${needsSeparator ? " " : ""}${target.definition.initialText}`;
        const nextValue = `${value.slice(0, target.start)}${insertion}${value.slice(target.start)}`;
        const nextCursor = target.start + insertion.length;
        return {
          action: "edit",
          edit: {
            value: nextValue,
            cursorPosition: nextCursor,
            selection: { start: nextCursor, end: nextCursor },
            targetParameterId: target.definition.id,
            autocomplete: target.definition.autocomplete,
          },
        };
      }
    }

    return {
      action: "select",
      cursorPosition: target.start,
      selection: { start: target.start, end: target.end },
      targetParameterId: target.definition.id,
      autocomplete: target.definition.autocomplete,
    };
  }
}

export const defaultSlashCommandController = new SlashCommandComposerController();

export function isIgnoredUserCommandValue(
  value: ComposerSlashCommand,
): value is ComposerIgnoredUserSlashCommand {
  return value.kind === "ignore" || value.kind === "unignore";
}
