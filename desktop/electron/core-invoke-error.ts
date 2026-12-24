export interface CoreInvokeErrorPayload {
  __coreInvokeError: true;
  error?: unknown;
  message: string;
}

export interface SidecarResponseResult {
  ok: unknown;
  err?: unknown;
}

const SENSITIVE_ARG_KEY_PATTERN =
  /(password|token|secret|passphrase|api[-_]?key|recovery[-_]?key|backup[-_]?key|private[-_]?key|access[-_]?token|refresh[-_]?token|metadata[-_]?removal|^source[-_]?json$|^callback[-_]?url$|^authorization[-_]?url$|^state$|^path$|^sourcePath$|^data$|^dataBase64$)/i;
const MAX_STRING_LENGTH = 240;
const MAX_ARRAY_ITEMS = 12;
const MAX_OBJECT_KEYS = 24;
const MAX_REDACTION_DEPTH = 5;
const EXPECTED_PROFILE_HTTP_STATUSES = new Set([403, 404, 429, 502, 503, 504]);
const EXPECTED_PROFILE_MATRIX_ERROR_CODES = new Set([
  "M_NOT_FOUND",
  "M_FORBIDDEN",
  "M_LIMIT_EXCEEDED",
]);

export function isCoreInvokeErrorPayload(value: unknown): value is CoreInvokeErrorPayload {
  return typeof value === "object"
    && value !== null
    && "__coreInvokeError" in value
    && (value as { __coreInvokeError?: unknown }).__coreInvokeError === true
    && "message" in value
    && typeof (value as { message?: unknown }).message === "string";
}

export function isStructuredCommandError(value: unknown): value is Record<string, unknown> {
  return typeof value === "object"
    && value !== null
    && "kind" in value
    && typeof (value as { kind?: unknown }).kind === "string"
    && "message" in value
    && typeof (value as { message?: unknown }).message === "string";
}

export function normalizeInvokeError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(sidecarErrorMessage(error) ?? String(error));
}

export function isExpectedCoreInvokeError(
  command: string,
  message: string,
  error?: unknown,
): boolean {
  if (
    (command === "open_room_timeline" || command === "open_room_timeline_around_event")
    && message === "Timeline open was superseded"
  ) {
    return true;
  }
  if (
    command === "start_room_voice_screen_share"
    && (
      message.includes("Screen selection was cancelled.")
      || message.includes("Screen sharing was stopped.")
    )
  ) {
    return true;
  }
  if (command === "get_user_profile" && isStructuredCommandError(error)) {
    if (error.kind === "Network" || error.kind === "Timeout") {
      return true;
    }
    if (error.kind === "MatrixApi") {
      const httpStatus = error["httpStatusCode"];
      const matrixCode = error["matrixErrorCode"];
      if (
        (typeof httpStatus === "number" && EXPECTED_PROFILE_HTTP_STATUSES.has(httpStatus))
        || (typeof matrixCode === "string" && EXPECTED_PROFILE_MATRIX_ERROR_CODES.has(matrixCode))
      ) {
        return true;
      }
    }
  }
  return false;
}

export function redactCoreInvokeArgs(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    return value.length > MAX_STRING_LENGTH
      ? `${value.slice(0, MAX_STRING_LENGTH)}...`
      : value;
  }
  if (typeof value !== "object") return String(value);
  if (depth >= MAX_REDACTION_DEPTH) return "[MaxDepth]";

  if (Array.isArray(value)) {
    const items = value
      .slice(0, MAX_ARRAY_ITEMS)
      .map((item) => redactCoreInvokeArgs(item, depth + 1));
    if (value.length > MAX_ARRAY_ITEMS) {
      items.push(`[${value.length - MAX_ARRAY_ITEMS} more items]`);
    }
    return items;
  }

  const entries = Object.entries(value as Record<string, unknown>);
  const redacted: Record<string, unknown> = {};
  for (const [key, entryValue] of entries.slice(0, MAX_OBJECT_KEYS)) {
    redacted[key] = SENSITIVE_ARG_KEY_PATTERN.test(key)
      ? "[REDACTED]"
      : redactCoreInvokeArgs(entryValue, depth + 1);
  }
  if (entries.length > MAX_OBJECT_KEYS) {
    redacted.__truncatedKeys = entries.length - MAX_OBJECT_KEYS;
  }
  return redacted;
}

export function hasSensitiveCoreInvokeArgs(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== "object" || depth >= MAX_REDACTION_DEPTH) {
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasSensitiveCoreInvokeArgs(item, depth + 1));
  }
  return Object.entries(value as Record<string, unknown>).some(([key, entryValue]) => (
    SENSITIVE_ARG_KEY_PATTERN.test(key)
    || hasSensitiveCoreInvokeArgs(entryValue, depth + 1)
  ));
}

export function redactCoreInvokeMessage(message: string, args: unknown): string {
  return hasSensitiveCoreInvokeArgs(args) ? "[REDACTED]" : message;
}

export function formatCoreInvokeFailure(command: string, args: unknown, message: string): string {
  let argsText = "";
  try {
    argsText = JSON.stringify(redactCoreInvokeArgs(args));
  } catch {
    argsText = "\"[Unserializable]\"";
  }
  return `[core-invoke] ${command} failed: ${redactCoreInvokeMessage(message, args)}; args=${argsText}`;
}

export function sidecarErrorMessage(error: unknown): string | undefined {
  if (typeof error === "string") return error;
  if (
    typeof error === "object"
    && error !== null
    && "message" in error
    && typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return undefined;
}

export function sidecarResponseResult(msg: Record<string, unknown>): SidecarResponseResult {
  if (Object.prototype.hasOwnProperty.call(msg, "err")) {
    const err = msg["err"];
    return {
      ok: undefined,
      err: isStructuredCommandError(err)
        ? err
        : sidecarErrorMessage(err) ?? "Core command failed",
    };
  }
  return {
    ok: msg["ok"],
  };
}

export function toCoreInvokeErrorPayload(
  error: unknown,
  args?: unknown,
): CoreInvokeErrorPayload {
  const normalized = normalizeInvokeError(error);
  const sensitive = hasSensitiveCoreInvokeArgs(args);
  const message = sensitive ? "Sensitive core command failed" : normalized.message;
  const payload: CoreInvokeErrorPayload = {
    __coreInvokeError: true,
    message,
  };
  if (isStructuredCommandError(error)) {
    payload.error = sensitive
      ? {
        kind: error.kind,
        code: error.code,
        matrixErrorCode: error.matrixErrorCode,
        httpStatusCode: error.httpStatusCode,
        message,
      }
      : error;
  }
  return payload;
}
