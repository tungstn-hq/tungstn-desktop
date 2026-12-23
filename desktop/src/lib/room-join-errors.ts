import i18next from "i18next";
import { CoreCommandError } from "@/core/bridge/common";
import { commandErrorCode } from "@/core/bridge/image-preparation-errors";
import type {
  CommandError,
  CommandErrorCode,
  ErrorKind,
} from "@/core/types";

export type RoomJoinErrorCategory =
  | "cancelled"
  | "not-found"
  | "rate-limited"
  | "forbidden"
  | "timeout"
  | "network"
  | "server-unavailable"
  | "unsupported-version"
  | "invalid-address"
  | "unknown";

export interface RoomJoinErrorDescriptor {
  category: RoomJoinErrorCategory;
  blocksJoin: boolean;
  canJoinAnyway: boolean;
  tone: "destructive" | "warning";
  message: string;
  retryAfterSeconds: number | null;
}

interface CommandErrorFields {
  kind: ErrorKind | null;
  code: CommandErrorCode | null;
  matrixErrorCode: string | null;
  httpStatusCode: number | null;
  retryAfterMs: number | null;
  message: string;
}

function readCommandErrorFields(error: unknown): CommandErrorFields {
  if (error instanceof CoreCommandError) {
    return {
      kind: error.kind,
      code: commandErrorCode(error.code),
      matrixErrorCode: error.matrixErrorCode,
      httpStatusCode: error.httpStatusCode,
      retryAfterMs: error.retryAfterMs,
      message: error.message,
    };
  }

  if (typeof error === "object" && error !== null) {
    const record = error as Partial<CommandError> & { message?: unknown };
    return {
      kind: typeof record.kind === "string" ? record.kind : null,
      code: commandErrorCode(record.code),
      matrixErrorCode: typeof record.matrixErrorCode === "string" ? record.matrixErrorCode : null,
      httpStatusCode: typeof record.httpStatusCode === "number" ? record.httpStatusCode : null,
      retryAfterMs: typeof record.retryAfterMs === "number" && Number.isFinite(record.retryAfterMs)
        ? record.retryAfterMs
        : null,
      message: typeof record.message === "string" ? record.message : "",
    };
  }

  return {
    kind: null,
    code: null,
    matrixErrorCode: null,
    httpStatusCode: null,
    retryAfterMs: null,
    message: error instanceof Error ? error.message : String(error ?? ""),
  };
}

export function isRoomJoinCancelledError(error: unknown): boolean {
  return readCommandErrorFields(error).code === "RoomJoinCancelled";
}

export function classifyRoomJoinError(
  error: unknown,
  serverName: string | null,
  context: "preview" | "join",
): RoomJoinErrorDescriptor {
  const fields = readCommandErrorFields(error);

  if (fields.code === "RoomJoinCancelled") {
    return {
      category: "cancelled",
      blocksJoin: false,
      canJoinAnyway: false,
      tone: "warning",
      message: i18next.t("roomJoin.errors.cancelled", { defaultValue: "Join cancelled." }),
      retryAfterSeconds: null,
    };
  }

  if (
    fields.matrixErrorCode === "M_NOT_FOUND"
    || fields.httpStatusCode === 404
    || fields.kind === "RoomNotFound"
  ) {
    return {
      category: "not-found",
      blocksJoin: true,
      canJoinAnyway: false,
      tone: "destructive",
      message: serverName
        ? i18next.t("roomJoin.errors.notFoundOnServer", {
          server: serverName,
          defaultValue: "No room or space found on {{server}}.",
        })
        : i18next.t("roomJoin.errors.notFound", {
          defaultValue: "No room or space found for that address.",
        }),
      retryAfterSeconds: null,
    };
  }

  if (fields.matrixErrorCode === "M_LIMIT_EXCEEDED" || fields.httpStatusCode === 429) {
    const retryAfterSeconds = fields.retryAfterMs !== null && fields.retryAfterMs > 0
      ? Math.max(1, Math.ceil(fields.retryAfterMs / 1000))
      : null;
    return {
      category: "rate-limited",
      blocksJoin: false,
      canJoinAnyway: context === "preview",
      tone: "warning",
      message: retryAfterSeconds !== null
        ? i18next.t("roomJoin.errors.rateLimitedSeconds", {
          seconds: retryAfterSeconds,
          defaultValue: "Rate-limited. Try again in {{seconds}}s.",
        })
        : i18next.t("roomJoin.errors.rateLimited", {
          defaultValue: "Rate-limited. Try again in a moment.",
        }),
      retryAfterSeconds,
    };
  }

  if (fields.kind === "InvalidArguments") {
    return {
      category: "invalid-address",
      blocksJoin: true,
      canJoinAnyway: false,
      tone: "destructive",
      message: i18next.t("roomJoin.errors.invalidAddress", {
        defaultValue: "Enter #room:server, !id:server, or a Matrix link.",
      }),
      retryAfterSeconds: null,
    };
  }

  if (fields.matrixErrorCode === "M_UNSUPPORTED_ROOM_VERSION") {
    return {
      category: "unsupported-version",
      blocksJoin: context === "join",
      canJoinAnyway: context === "preview",
      tone: context === "join" ? "destructive" : "warning",
      message: i18next.t("roomJoin.errors.unsupportedRoomVersion", {
        defaultValue: "Your homeserver doesn't support this room's version.",
      }),
      retryAfterSeconds: null,
    };
  }

  if (
    fields.matrixErrorCode === "M_FORBIDDEN"
    || fields.matrixErrorCode === "M_UNABLE_TO_AUTHORISE_JOIN"
    || fields.httpStatusCode === 403
  ) {
    if (context === "preview") {
      return {
        category: "forbidden",
        blocksJoin: false,
        canJoinAnyway: true,
        tone: "warning",
        message: serverName
          ? i18next.t("roomJoin.errors.unreachablePreviewServer", {
            server: serverName,
            defaultValue: "Couldn't reach {{server}} to preview.",
          })
          : i18next.t("roomJoin.errors.unreachablePreview", {
            defaultValue: "Couldn't load room preview.",
          }),
        retryAfterSeconds: null,
      };
    }

    return {
      category: "forbidden",
      blocksJoin: true,
      canJoinAnyway: false,
      tone: "destructive",
      message: i18next.t("roomJoin.errors.forbidden", {
        defaultValue: "You don't have permission to join this room.",
      }),
      retryAfterSeconds: null,
    };
  }

  if (fields.kind === "Timeout") {
    if (context === "preview") {
      return {
        category: "timeout",
        blocksJoin: false,
        canJoinAnyway: true,
        tone: "warning",
        message: serverName
          ? i18next.t("roomJoin.errors.unreachablePreviewServer", {
            server: serverName,
            defaultValue: "Couldn't reach {{server}} to preview.",
          })
          : i18next.t("roomJoin.errors.timeoutPreview", {
            defaultValue: "Timed out while checking this room.",
          }),
        retryAfterSeconds: null,
      };
    }

    return {
      category: "timeout",
      blocksJoin: false,
      canJoinAnyway: false,
      tone: "warning",
      message: serverName
        ? i18next.t("roomJoin.errors.timeoutJoinServer", {
          server: serverName,
          defaultValue: "Timed out while joining via {{server}}.",
        })
        : i18next.t("roomJoin.errors.timeoutJoin", {
          defaultValue: "Timed out while joining this room.",
        }),
      retryAfterSeconds: null,
    };
  }

  if (
    fields.kind === "Network"
    || fields.httpStatusCode === 502
    || fields.httpStatusCode === 503
    || fields.httpStatusCode === 504
  ) {
    const category: RoomJoinErrorCategory = fields.kind === "Network" ? "network" : "server-unavailable";
    if (context === "preview") {
      return {
        category,
        blocksJoin: false,
        canJoinAnyway: true,
        tone: "warning",
        message: serverName
          ? i18next.t("roomJoin.errors.unreachablePreviewServer", {
            server: serverName,
            defaultValue: "Couldn't reach {{server}} to preview.",
          })
          : i18next.t("roomJoin.errors.unreachablePreview", {
            defaultValue: "Couldn't load room preview.",
          }),
        retryAfterSeconds: null,
      };
    }

    return {
      category,
      blocksJoin: false,
      canJoinAnyway: false,
      tone: "warning",
      message: serverName
        ? i18next.t("roomJoin.errors.unreachableJoinServer", {
          server: serverName,
          defaultValue: "Couldn't reach {{server}} to join.",
        })
        : i18next.t("roomJoin.errors.unreachableJoin", {
          defaultValue: "Couldn't reach the server to join.",
        }),
      retryAfterSeconds: null,
    };
  }

  if (context === "preview") {
    return {
      category: "unknown",
      blocksJoin: false,
      canJoinAnyway: true,
      tone: "warning",
      message: serverName
        ? i18next.t("roomJoin.errors.unreachablePreviewServer", {
          server: serverName,
          defaultValue: "Couldn't reach {{server}} to preview.",
        })
        : i18next.t("roomJoin.errors.unreachablePreview", {
          defaultValue: "Couldn't load room preview.",
        }),
      retryAfterSeconds: null,
    };
  }

  return {
    category: "unknown",
    blocksJoin: false,
    canJoinAnyway: false,
    tone: "destructive",
    message: fields.message.trim() || i18next.t("roomJoin.errors.joinFailed", {
      defaultValue: "Couldn't join this room.",
    }),
    retryAfterSeconds: null,
  };
}
