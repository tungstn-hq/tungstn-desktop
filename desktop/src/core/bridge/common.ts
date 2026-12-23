import type { CommandError, Result } from "../../generated/bindings";
import { requireElectronApi } from "../platform/electron-api";
import { commandErrorCode, imagePreparationErrorMessage } from "./image-preparation-errors";

function commandErrorFromUnknown(error: unknown): CommandError | null {
  if (typeof error !== "object" || error === null) return null;
  const record = error as Record<string, unknown>;
  if (typeof record.kind !== "string" || typeof record.message !== "string") {
    return null;
  }
  return {
    kind: record.kind as CommandError["kind"],
    code: commandErrorCode(record.code),
    matrixErrorCode:
      typeof record.matrixErrorCode === "string" ? record.matrixErrorCode : null,
    httpStatusCode:
      typeof record.httpStatusCode === "number" ? record.httpStatusCode : null,
    message: record.message,
    retryAfterMs: typeof record.retryAfterMs === "number" && Number.isFinite(record.retryAfterMs) && record.retryAfterMs >= 0 ? record.retryAfterMs : null,
  };
}

export class CoreCommandError extends Error {
  readonly retryAfterMs: number | null;
  readonly code: CommandError["code"];
  readonly httpStatusCode: CommandError["httpStatusCode"];
  readonly kind: CommandError["kind"];
  readonly matrixErrorCode: CommandError["matrixErrorCode"];

  constructor(error: CommandError) {
    super(imagePreparationErrorMessage(error.code) || error.message);
    this.name = error.kind;
    this.retryAfterMs = error.retryAfterMs ?? null;
    this.code = error.code;
    this.httpStatusCode = error.httpStatusCode;
    this.kind = error.kind;
    this.matrixErrorCode = error.matrixErrorCode;
  }
}

export function rethrowCommandError(error: unknown): never {
  const commandError = commandErrorFromUnknown(error);
  if (commandError) throw new CoreCommandError(commandError);
  throw error;
}

/** Unwrap a specta Result: throw on error, return data on success. */
export function unwrap<T>(result: Result<T, CommandError>): T {
  if (result.status === "error") {
    throw new CoreCommandError(result.error);
  }
  return result.data;
}

export function invokeCore<T>(
  command: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const invoker = requireElectronApi("Core commands").coreCommands[command];
  if (!invoker) {
    throw new Error(`Unknown core command: ${command}`);
  }
  return invoker(args ?? {}) as Promise<T>;
}
