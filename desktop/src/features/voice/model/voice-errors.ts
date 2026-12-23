export interface VoiceErrorDetails {
  name: string | null;
  message: string;
  cause: string | null;
}

export function getVoiceErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function serializeVoiceError(error: unknown): VoiceErrorDetails {
  if (!(error instanceof Error)) {
    return {
      name: null,
      message: String(error),
      cause: null,
    };
  }

  return {
    name: error.name || null,
    message: error.message,
    cause: serializeErrorCause(error),
  };
}

function serializeErrorCause(error: Error): string | null {
  if (!("cause" in error) || error.cause === undefined) return null;
  if (error.cause instanceof Error) {
    return `${error.cause.name}: ${error.cause.message}`;
  }
  return String(error.cause);
}
