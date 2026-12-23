import i18next from "i18next";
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
    return {
      ok: false,
      message: i18next.t("timeline.composer.slash.validation.unexpectedText", {
        text: draft.unexpectedText,
        defaultValue: "Unexpected text: {{text}}",
      }),
    };
  }

  const invalidParameter = draft.parameters.find((parameter) => parameter.validation.state !== "valid");
  if (invalidParameter) {
    return {
      ok: false,
      message: invalidParameter.validation.message ?? i18next.t("timeline.composer.slash.validation.invalidParameter", {
        defaultValue: "Invalid slash command parameter.",
      }),
    };
  }

  return null;
}

abstract class BaseSlashCommand<TValue extends ComposerSlashCommand> implements SlashCommand<TValue> {
  abstract readonly id: string;
  abstract readonly name: string;
  abstract get description(): string;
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
  readonly behavior = "execute";
  readonly parameters = [
    new MatrixRoomAddressSlashCommandParameter({
      id: "roomAddress",
      label: () => i18next.t("timeline.composer.slash.join.usageParam", {
        defaultValue: "#room:server",
      }),
      placeholder: () => i18next.t("timeline.composer.slash.join.placeholder", {
        defaultValue: "#room:server or !id:server",
      }),
      required: true,
    }),
  ];
  readonly searchLabels = ["join", "room", "space"];

  get description(): string {
    return i18next.t("timeline.composer.slash.join.description", {
      defaultValue: "Join a room or space",
    });
  }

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
    return context.submitRoomJoin(parsed.roomAddress);
  }
}

export class LeaveRoomSlashCommand extends BaseSlashCommand<ComposerLeaveRoomSlashCommand> {
  readonly id = "leave";
  readonly name = "leave";
  readonly behavior = "execute";
  readonly parameters = [];
  readonly searchLabels = ["leave", "room"];

  get description(): string {
    return i18next.t("timeline.composer.slash.leave.description", {
      defaultValue: "Leave this room",
    });
  }

  parse(draft: SlashCommandDraft): SlashCommandParseOutcome<ComposerLeaveRoomSlashCommand> {
    return draft.unexpectedText
      ? {
        ok: false,
        message: i18next.t("timeline.composer.slash.leave.usageError", {
          defaultValue: "Usage: /leave",
        }),
      }
      : { ok: true, value: { kind: "leave" } };
  }

  async execute(context: SlashCommandExecutionContext): Promise<SlashCommandExecutionResult> {
    context.confirmLeaveRoom(context.clientId, context.roomId);
    return {};
  }
}

export class GifSlashCommand extends BaseSlashCommand<ComposerGifSlashCommand> {
  readonly id = "gif";
  readonly name = "gif";
  readonly behavior = "composer-mode";
  readonly parameters = [
    new FreeTextSlashCommandParameter({
      id: "query",
      label: () => i18next.t("timeline.composer.slash.gif.param", { defaultValue: "search" }),
      placeholder: () => i18next.t("timeline.composer.slash.gif.param", { defaultValue: "search" }),
      required: false,
      variadic: true,
    }),
  ];
  readonly searchLabels = ["gif"];

  get description(): string {
    return i18next.t("timeline.composer.slash.gif.description", {
      defaultValue: "Search GIFs",
    });
  }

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
      label: () => i18next.t("timeline.composer.slash.common.matrixUserParam", {
        defaultValue: "Matrix MXID",
      }),
      placeholder: () => i18next.t("timeline.composer.slash.common.matrixUserParam", {
        defaultValue: "Matrix MXID",
      }),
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
      return {
        successMessage: i18next.t("timeline.composer.slash.ignore.success", {
          userId: parsed.userId,
          defaultValue: "Ignored {{userId}}",
        }),
      };
    }

    await context.unignoreUser(context.clientId, parsed.userId);
    return {
      successMessage: i18next.t("timeline.composer.slash.unignore.success", {
        userId: parsed.userId,
        defaultValue: "Unignored {{userId}}",
      }),
    };
  }
}

export class IgnoreSlashCommand extends IgnoredUserSlashCommand {
  readonly id = "ignore";
  readonly name = "ignore";
  readonly searchLabels = ["ignore"];
  protected readonly kind = "ignore";

  get description(): string {
    return i18next.t("timeline.composer.slash.ignore.description", {
      defaultValue: "Ignore a Matrix user",
    });
  }
}

export class UnignoreSlashCommand extends IgnoredUserSlashCommand {
  readonly id = "unignore";
  readonly name = "unignore";
  readonly searchLabels = ["unignore"];
  protected readonly kind = "unignore";

  get description(): string {
    return i18next.t("timeline.composer.slash.unignore.description", {
      defaultValue: "Unignore a Matrix user",
    });
  }
}

type ComposerModerationSlashCommand = ComposerKickUserSlashCommand | ComposerBanUserSlashCommand;

abstract class RoomModerationSlashCommand<TValue extends ComposerModerationSlashCommand>
  extends BaseSlashCommand<TValue> {
  readonly behavior = "execute";
  abstract readonly requiredPermission: SlashCommandRequiredPermission;
  readonly parameters = [
    new MatrixUserIdSlashCommandParameter({
      id: "userId",
      label: () => i18next.t("timeline.composer.slash.common.matrixUserParam", {
        defaultValue: "Matrix MXID",
      }),
      placeholder: () => i18next.t("timeline.composer.slash.common.matrixUserParam", {
        defaultValue: "Matrix MXID",
      }),
      required: true,
    }),
    new FreeTextSlashCommandParameter({
      id: "reason",
      label: () => i18next.t("timeline.composer.slash.common.reasonParam", {
        defaultValue: "reason",
      }),
      placeholder: () => i18next.t("timeline.composer.slash.common.reasonParam", {
        defaultValue: "reason",
      }),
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
  readonly requiredPermission = "can_kick";
  readonly searchLabels = ["kick"];
  protected readonly kind = "kick";

  get description(): string {
    return i18next.t("timeline.composer.slash.kick.description", {
      defaultValue: "Kick a user from this room",
    });
  }

  async execute(
    context: SlashCommandExecutionContext,
    parsed: ComposerKickUserSlashCommand,
  ): Promise<SlashCommandExecutionResult> {
    if (parsed.kind !== "kick") return {};

    await context.kickRoomUser(context.clientId, context.roomId, parsed.userId, parsed.reason);
    return {
      successMessage: i18next.t("timeline.composer.slash.kick.success", {
        userId: parsed.userId,
        defaultValue: "Kicked {{userId}}",
      }),
    };
  }
}

export class BanUserSlashCommand extends RoomModerationSlashCommand<ComposerBanUserSlashCommand> {
  readonly id = "ban";
  readonly name = "ban";
  readonly requiredPermission = "can_ban";
  readonly searchLabels = ["ban"];
  protected readonly kind = "ban";

  get description(): string {
    return i18next.t("timeline.composer.slash.ban.description", {
      defaultValue: "Ban a user from this room",
    });
  }

  async execute(
    context: SlashCommandExecutionContext,
    parsed: ComposerBanUserSlashCommand,
  ): Promise<SlashCommandExecutionResult> {
    if (parsed.kind !== "ban") return {};

    await context.banRoomUser(context.clientId, context.roomId, parsed.userId, parsed.reason);
    return {
      successMessage: i18next.t("timeline.composer.slash.ban.success", {
        userId: parsed.userId,
        defaultValue: "Banned {{userId}}",
      }),
    };
  }
}

export class MeSlashCommand extends BaseSlashCommand<ComposerMeSlashCommand> {
  readonly id = "me";
  readonly name = "me";
  readonly behavior = "execute";
  readonly parameters = [
    new FreeTextSlashCommandParameter({
      id: "action",
      label: () => i18next.t("timeline.composer.slash.me.param", { defaultValue: "action" }),
      placeholder: () => i18next.t("timeline.composer.slash.me.param", { defaultValue: "action" }),
      required: true,
      variadic: true,
    }),
  ];
  readonly searchLabels = ["me", "emote", "action"];

  get description(): string {
    return i18next.t("timeline.composer.slash.me.description", {
      defaultValue: "Send an action message",
    });
  }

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
