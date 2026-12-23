import {
  FreeTextSlashCommandParameter,
  MatrixRoomAddressSlashCommandParameter,
  MatrixUserIdSlashCommandParameter,
} from "./composer-slash-command-parameters";
import type {
  ComposerBanUserSlashCommand,
  ComposerGifSlashCommand,
  ComposerIgnoredUserSlashCommand,
  ComposerJoinRoomSlashCommand,
  ComposerKickUserSlashCommand,
  ComposerLeaveRoomSlashCommand,
  ComposerMeSlashCommand,
  ComposerSlashCommand,
  SlashCommand,
  SlashCommandDraft,
  SlashCommandExecutionContext,
  SlashCommandExecutionResult,
  SlashCommandParseOutcome,
  SlashCommandRequiredPermission,
} from "./composer-slash-command-types";

function getParameterValue(draft: SlashCommandDraft, parameterId: string): string {
  return draft.parameters.find((parameter) => parameter.definition.id === parameterId)?.value.trim() ?? "";
}

function parseNoExtraArguments(draft: SlashCommandDraft): { ok: false; message: string } | null {
  if (draft.unexpectedText) {
    return { ok: false, message: `Unexpected text: ${draft.unexpectedText}` };
  }

  const invalidParameter = draft.parameters.find((parameter) => parameter.validation.state !== "valid");
  if (invalidParameter) {
    return {
      ok: false,
      message: invalidParameter.validation.message ?? "Invalid slash command parameter.",
    };
  }

  return null;
}

abstract class BaseSlashCommand<TValue extends ComposerSlashCommand> implements SlashCommand<TValue> {
  abstract readonly id: string;
  abstract readonly name: string;
  abstract readonly description: string;
  abstract readonly behavior: SlashCommand["behavior"];
  abstract readonly parameters: SlashCommand["parameters"];
  abstract readonly searchLabels: readonly string[];
  abstract parse(draft: SlashCommandDraft): SlashCommandParseOutcome<TValue>;

  protected getParameterValue(draft: SlashCommandDraft, parameterId: string): string {
    return getParameterValue(draft, parameterId);
  }

  protected parseNoExtraArguments(draft: SlashCommandDraft): { ok: false; message: string } | null {
    return parseNoExtraArguments(draft);
  }
}

export class JoinRoomSlashCommand extends BaseSlashCommand<ComposerJoinRoomSlashCommand> {
  readonly id = "join";
  readonly name = "join";
  readonly description = "Join a room or space";
  readonly behavior = "execute";
  readonly parameters = [
    new MatrixRoomAddressSlashCommandParameter({
      id: "roomAddress",
      label: "room/space address",
      placeholder: "room/space address",
      required: true,
    }),
  ];
  readonly searchLabels = ["join", "room", "space"];

  parse(draft: SlashCommandDraft): SlashCommandParseOutcome<ComposerJoinRoomSlashCommand> {
    const failure = this.parseNoExtraArguments(draft);
    if (failure) return failure;

    return {
      ok: true,
      value: {
        kind: "join",
        roomAddress: this.getParameterValue(draft, "roomAddress"),
      },
    };
  }

  async execute(
    context: SlashCommandExecutionContext,
    parsed: ComposerJoinRoomSlashCommand,
  ): Promise<SlashCommandExecutionResult> {
    if (parsed.kind !== "join") return {};

    const preview = await context.previewRoomByAddress(parsed.roomAddress, context.clientId);
    const joinedRoomId = await context.joinRoomByAddress(parsed.roomAddress, context.clientId);
    await context.focusJoinedRoomOrSpace(preview, joinedRoomId);
    return { successMessage: `Joined ${joinedRoomId}` };
  }
}

export class LeaveRoomSlashCommand extends BaseSlashCommand<ComposerLeaveRoomSlashCommand> {
  readonly id = "leave";
  readonly name = "leave";
  readonly description = "Leave this room";
  readonly behavior = "execute";
  readonly parameters = [];
  readonly searchLabels = ["leave", "room"];

  parse(draft: SlashCommandDraft): SlashCommandParseOutcome<ComposerLeaveRoomSlashCommand> {
    return draft.unexpectedText ? { ok: false, message: "Usage: /leave" } : { ok: true, value: { kind: "leave" } };
  }

  async execute(context: SlashCommandExecutionContext): Promise<SlashCommandExecutionResult> {
    context.confirmLeaveRoom(context.clientId, context.roomId);
    return {};
  }
}

export class GifSlashCommand extends BaseSlashCommand<ComposerGifSlashCommand> {
  readonly id = "gif";
  readonly name = "gif";
  readonly description = "Search GIFs";
  readonly behavior = "composer-mode";
  readonly parameters = [
    new FreeTextSlashCommandParameter({
      id: "query",
      label: "search",
      placeholder: "search",
      required: false,
      variadic: true,
    }),
  ];
  readonly searchLabels = ["gif"];

  parse(draft: SlashCommandDraft): SlashCommandParseOutcome<ComposerGifSlashCommand> {
    return {
      ok: true,
      value: {
        kind: "gif",
        query: this.getParameterValue(draft, "query"),
      },
    };
  }
}

abstract class IgnoredUserSlashCommand extends BaseSlashCommand<ComposerIgnoredUserSlashCommand> {
  readonly behavior = "execute";
  readonly parameters = [
    new MatrixUserIdSlashCommandParameter({
      id: "userId",
      label: "Matrix MXID",
      placeholder: "Matrix MXID",
      required: true,
    }),
  ];

  protected abstract readonly kind: ComposerIgnoredUserSlashCommand["kind"];

  parse(draft: SlashCommandDraft): SlashCommandParseOutcome<ComposerIgnoredUserSlashCommand> {
    const failure = this.parseNoExtraArguments(draft);
    if (failure) return failure;

    return {
      ok: true,
      value: {
        kind: this.kind,
        userId: this.getParameterValue(draft, "userId"),
      },
    };
  }

  async execute(
    context: SlashCommandExecutionContext,
    parsed: ComposerIgnoredUserSlashCommand,
  ): Promise<SlashCommandExecutionResult> {
    if (parsed.kind !== this.kind) return {};

    if (this.kind === "ignore") {
      await context.ignoreUser(context.clientId, parsed.userId);
      return { successMessage: `Ignored ${parsed.userId}` };
    }

    await context.unignoreUser(context.clientId, parsed.userId);
    return { successMessage: `Unignored ${parsed.userId}` };
  }
}

export class IgnoreSlashCommand extends IgnoredUserSlashCommand {
  readonly id = "ignore";
  readonly name = "ignore";
  readonly description = "Ignore a Matrix user";
  readonly searchLabels = ["ignore"];
  protected readonly kind = "ignore";
}

export class UnignoreSlashCommand extends IgnoredUserSlashCommand {
  readonly id = "unignore";
  readonly name = "unignore";
  readonly description = "Unignore a Matrix user";
  readonly searchLabels = ["unignore"];
  protected readonly kind = "unignore";
}

type ComposerModerationSlashCommand = ComposerKickUserSlashCommand | ComposerBanUserSlashCommand;

abstract class RoomModerationSlashCommand<TValue extends ComposerModerationSlashCommand>
  extends BaseSlashCommand<TValue> {
  readonly behavior = "execute";
  abstract readonly requiredPermission: SlashCommandRequiredPermission;
  readonly parameters = [
    new MatrixUserIdSlashCommandParameter({
      id: "userId",
      label: "Matrix MXID",
      placeholder: "Matrix MXID",
      required: true,
    }),
    new FreeTextSlashCommandParameter({
      id: "reason",
      label: "reason",
      placeholder: "reason",
      required: false,
      variadic: true,
    }),
  ];

  protected abstract readonly kind: TValue["kind"];

  parse(draft: SlashCommandDraft): SlashCommandParseOutcome<TValue> {
    const failure = this.parseNoExtraArguments(draft);
    if (failure) return failure;

    const rawReason = this.getParameterValue(draft, "reason");
    return {
      ok: true,
      value: {
        kind: this.kind,
        userId: this.getParameterValue(draft, "userId"),
        reason: rawReason.length > 0 ? rawReason : null,
      } as TValue,
    };
  }
}

export class KickUserSlashCommand extends RoomModerationSlashCommand<ComposerKickUserSlashCommand> {
  readonly id = "kick";
  readonly name = "kick";
  readonly description = "Kick a user from this room";
  readonly requiredPermission = "can_kick";
  readonly searchLabels = ["kick"];
  protected readonly kind = "kick";

  async execute(
    context: SlashCommandExecutionContext,
    parsed: ComposerKickUserSlashCommand,
  ): Promise<SlashCommandExecutionResult> {
    if (parsed.kind !== "kick") return {};

    await context.kickRoomUser(context.clientId, context.roomId, parsed.userId, parsed.reason);
    return { successMessage: `Kicked ${parsed.userId}` };
  }
}

export class BanUserSlashCommand extends RoomModerationSlashCommand<ComposerBanUserSlashCommand> {
  readonly id = "ban";
  readonly name = "ban";
  readonly description = "Ban a user from this room";
  readonly requiredPermission = "can_ban";
  readonly searchLabels = ["ban"];
  protected readonly kind = "ban";

  async execute(
    context: SlashCommandExecutionContext,
    parsed: ComposerBanUserSlashCommand,
  ): Promise<SlashCommandExecutionResult> {
    if (parsed.kind !== "ban") return {};

    await context.banRoomUser(context.clientId, context.roomId, parsed.userId, parsed.reason);
    return { successMessage: `Banned ${parsed.userId}` };
  }
}

export class MeSlashCommand extends BaseSlashCommand<ComposerMeSlashCommand> {
  readonly id = "me";
  readonly name = "me";
  readonly description = "Send an action message";
  readonly behavior = "execute";
  readonly parameters = [
    new FreeTextSlashCommandParameter({
      id: "action",
      label: "action",
      placeholder: "action",
      required: true,
      variadic: true,
    }),
  ];
  readonly searchLabels = ["me", "emote", "action"];

  parse(draft: SlashCommandDraft): SlashCommandParseOutcome<ComposerMeSlashCommand> {
    const failure = this.parseNoExtraArguments(draft);
    if (failure) return failure;

    return {
      ok: true,
      value: {
        kind: "me",
        body: this.getParameterValue(draft, "action"),
      },
    };
  }

  async execute(
    context: SlashCommandExecutionContext,
    parsed: ComposerMeSlashCommand,
  ): Promise<SlashCommandExecutionResult> {
    if (parsed.kind !== "me") return {};

    await context.sendEmoteMessage(parsed.body);
    return { draftHandled: true };
  }
}
