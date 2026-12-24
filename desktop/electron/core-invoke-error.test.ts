import { describe, expect, it } from "vitest";
import {
  formatCoreInvokeFailure,
  hasSensitiveCoreInvokeArgs,
  isCoreInvokeErrorPayload,
  isExpectedCoreInvokeError,
  normalizeInvokeError,
  redactCoreInvokeMessage,
  redactCoreInvokeArgs,
  sidecarResponseResult,
  toCoreInvokeErrorPayload,
} from "./core-invoke-error";

describe("core invoke error payload", () => {
  it("normalizes unknown errors to Error instances", () => {
    const err = normalizeInvokeError("network failed");
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("network failed");
  });

  it("creates sanitized payloads without stack traces", () => {
    const err = new Error("Failed to send read receipt");
    const payload = toCoreInvokeErrorPayload(err);
    expect(payload).toEqual({
      __coreInvokeError: true,
      message: "Failed to send read receipt",
    });
    expect("stack" in payload).toBe(false);
  });

  it("carries structured command errors without stack traces", () => {
    const err = {
      kind: "MatrixApi",
      code: "MatrixTooLarge",
      matrixErrorCode: "M_TOO_LARGE",
      httpStatusCode: 413,
      message: "The provided media is too large to upload.",
    };

    expect(toCoreInvokeErrorPayload(err)).toEqual({
      __coreInvokeError: true,
      error: err,
      message: "The provided media is too large to upload.",
    });
  });

  it("detects only valid core invoke error payloads", () => {
    expect(isCoreInvokeErrorPayload({
      __coreInvokeError: true,
      message: "x",
    })).toBe(true);
    expect(isCoreInvokeErrorPayload({
      __coreInvokeError: true,
      message: 123,
    })).toBe(false);
    expect(isCoreInvokeErrorPayload(new Error("x"))).toBe(false);
  });

  it("preserves structured sidecar command errors", () => {
    const err = {
      kind: "MatrixApi",
      code: "MatrixTooLarge",
      message: "Invalid username or password",
    };

    expect(sidecarResponseResult({
      id: "1",
      type: "response",
      err,
    })).toEqual({
      ok: undefined,
      err,
    });
  });

  it("preserves server retry delays through the sidecar and renderer envelope", () => {
    const error = { kind: "MatrixApi", message: "Rate limited", httpStatusCode: 429, retryAfterMs: 180_000 };
    const result = sidecarResponseResult({ err: error });
    expect(toCoreInvokeErrorPayload(result.err, { clientId: "account", userId: "@alice:example.org" }).error).toEqual(error);
  });

  it("treats malformed sidecar error payloads as failures", () => {
    expect(sidecarResponseResult({
      id: "1",
      type: "response",
      err: { kind: "Other" },
    })).toEqual({
      ok: undefined,
      err: "Core command failed",
    });
  });

  it("recognizes superseded timeline opens and screen-share picker cancellation/stop as expected errors", () => {
    expect(isExpectedCoreInvokeError(
      "open_room_timeline",
      "Timeline open was superseded",
    )).toBe(true);
    expect(isExpectedCoreInvokeError(
      "start_room_voice_screen_share",
      "Screen selection was cancelled.",
    )).toBe(true);
    expect(isExpectedCoreInvokeError(
      "start_room_voice_screen_share",
      "Screen sharing was stopped.",
    )).toBe(true);
    expect(isExpectedCoreInvokeError("get_room", "Room not found")).toBe(false);
  });

  it("recognizes expected structured get_user_profile federation errors and rejects unexpected/unstructured ones", () => {
    const expectedErrors = [
      { kind: "Network", message: "Failed to load user profile" },
      { kind: "Timeout", message: "Failed to load user profile" },
      { kind: "MatrixApi", httpStatusCode: 403, message: "Failed to load user profile" },
      { kind: "MatrixApi", httpStatusCode: 404, message: "Failed to load user profile" },
      { kind: "MatrixApi", httpStatusCode: 429, message: "Failed to load user profile" },
      { kind: "MatrixApi", httpStatusCode: 502, message: "Failed to load user profile" },
      { kind: "MatrixApi", httpStatusCode: 503, message: "Failed to load user profile" },
      { kind: "MatrixApi", httpStatusCode: 504, message: "Failed to load user profile" },
      { kind: "MatrixApi", matrixErrorCode: "M_NOT_FOUND", message: "Failed to load user profile" },
      { kind: "MatrixApi", matrixErrorCode: "M_FORBIDDEN", message: "Failed to load user profile" },
      { kind: "MatrixApi", matrixErrorCode: "M_LIMIT_EXCEEDED", message: "Failed to load user profile" },
    ];
    for (const error of expectedErrors) {
      expect(
        isExpectedCoreInvokeError("get_user_profile", error.message, error),
        JSON.stringify(error),
      ).toBe(true);
    }

    const unexpectedErrors: unknown[] = [
      undefined,
      new Error("Failed to load user profile"),
      { kind: "ClientNotFound", message: "Failed to load user profile" },
      { kind: "SessionInvalidated", message: "Failed to load user profile" },
      { kind: "InvalidArguments", message: "Failed to load user profile" },
      { kind: "Storage", message: "Failed to load user profile" },
      { kind: "Other", message: "Failed to load user profile" },
      { kind: "MatrixApi", httpStatusCode: 400, message: "Failed to load user profile" },
      { kind: "MatrixApi", httpStatusCode: 401, message: "Failed to load user profile" },
      { kind: "MatrixApi", httpStatusCode: 500, message: "Failed to load user profile" },
    ];
    for (const error of unexpectedErrors) {
      expect(
        isExpectedCoreInvokeError("get_user_profile", "Failed to load user profile", error),
        JSON.stringify(error),
      ).toBe(false);
    }

    // Other commands are unaffected by structured federation profile rules.
    expect(
      isExpectedCoreInvokeError("get_room", "Failed", {
        kind: "MatrixApi",
        httpStatusCode: 502,
        message: "Failed",
      }),
    ).toBe(false);
  });

  it("redacts sensitive command arguments before formatting diagnostics", () => {
    expect(redactCoreInvokeArgs({
      clientId: "alice@example.org",
      password: "hunter2",
      nested: {
        accessToken: "secret-token",
        roomId: "!room:example.org",
      },
    })).toEqual({
      clientId: "alice@example.org",
      password: "[REDACTED]",
      nested: {
        accessToken: "[REDACTED]",
        roomId: "!room:example.org",
      },
    });

    expect(formatCoreInvokeFailure("delete_device", {
      password: "hunter2",
      deviceId: "ABC",
    }, "Room not found")).toBe(
      "[core-invoke] delete_device failed: [REDACTED]; args={\"password\":\"[REDACTED]\",\"deviceId\":\"ABC\"}",
    );
  });

  it.each(["source_json", "sourceJson"])("redacts encrypted file sources in nested %s arguments and echoed errors", (key) => {
    const raw = '{"key":{"k":"synthetic-fixture-key"}}';
    const args = { attachment: { thread_file: { [key]: raw } } };
    expect(redactCoreInvokeArgs(args)).toEqual({ attachment: { thread_file: { [key]: "[REDACTED]" } } });
    expect(formatCoreInvokeFailure("send_thread_file", args, raw)).not.toContain(raw);
    expect(toCoreInvokeErrorPayload(new Error(raw), args).message).not.toContain("fixture-key");
  });

  it("redacts removed image metadata if it reaches command diagnostics", () => {
    const args = { attachment: { metadata_removal: {
      removed_count: 1, details: "Exif.Image.Artist: PRIVATE-AUTHOR", truncated: false,
      retained_count: 1, retained_details: "ICC_PROFILE: PRIVATE-PROFILE", retained_truncated: false,
    } } };
    expect(redactCoreInvokeArgs(args)).toEqual({ attachment: { metadata_removal: "[REDACTED]" } });
    expect(formatCoreInvokeFailure("send_uploaded_attachment", args, "failed")).not.toContain("PRIVATE");
  });

  it("never includes recovery keys in diagnostics or renderer error payloads", () => {
    const recoveryKey = "EsTe dO nOt lOg tHiS rEcOvErY kEy";
    const args = {
      clientId: "alice@example.org",
      recoveryKey,
    };
    const error = {
      kind: "Other",
      code: null,
      matrixErrorCode: null,
      httpStatusCode: null,
      message: `The recovery key ${recoveryKey} is invalid`,
    };

    expect(hasSensitiveCoreInvokeArgs(args)).toBe(true);
    expect(redactCoreInvokeArgs(args)).toEqual({
      clientId: "alice@example.org",
      recoveryKey: "[REDACTED]",
    });
    expect(redactCoreInvokeMessage(error.message, args)).toBe("[REDACTED]");

    const diagnostic = formatCoreInvokeFailure(
      "recover_with_recovery_key",
      args,
      error.message,
    );
    const payload = toCoreInvokeErrorPayload(error, args);
    const serializedPayload = JSON.stringify(payload);

    expect(diagnostic).not.toContain(recoveryKey);
    expect(diagnostic).not.toContain("is invalid");
    expect(serializedPayload).not.toContain(recoveryKey);
    expect(serializedPayload).not.toContain("is invalid");
    expect(payload.message).toBe("Sensitive core command failed");
  });

  it.each(["apiKey", "api_key", "api-key"])("redacts %s arguments and echoed errors from diagnostics and error payloads", (key) => {
    const secretKey = "klipy-synthetic-secret-api-key-999";
    const args = {
      clientId: "alice@example.org",
      expectedBaseUrl: "https://api.klipy.com/v2",
      [key]: secretKey,
    };
    const error = new Error(`Rejected key ${secretKey}`);

    expect(hasSensitiveCoreInvokeArgs(args)).toBe(true);
    expect(redactCoreInvokeArgs(args)).toEqual({
      clientId: "alice@example.org",
      expectedBaseUrl: "https://api.klipy.com/v2",
      [key]: "[REDACTED]",
    });
    expect(redactCoreInvokeMessage(error.message, args)).toBe("[REDACTED]");

    const diagnostic = formatCoreInvokeFailure("set_gif_search_api_key", args, error.message);
    const payload = toCoreInvokeErrorPayload(error, args);

    expect(diagnostic).not.toContain(secretKey);
    expect(JSON.stringify(payload)).not.toContain(secretKey);
    expect(payload.message).toBe("Sensitive core command failed");
  });
});


describe("OAuth callback diagnostics", () => {
  it("redacts callback codes and state from arguments and echoed error messages", () => {
    const callbackUrl = "http://127.0.0.1:1234/oauth/callback?code=synthetic-private-code&state=synthetic-private-state";
    for (const key of ["callbackUrl", "callback_url", "authorization_url"]) {
      const args = { attemptId: "fixture-attempt", [key]: callbackUrl };
      const message = `Failed callback ${callbackUrl}`;
      expect(formatCoreInvokeFailure("complete_oauth_login", args, message)).not.toContain("synthetic-private");
      expect(JSON.stringify(toCoreInvokeErrorPayload(new Error(message), args))).not.toContain("synthetic-private");
    }
    expect(redactCoreInvokeArgs({ state: "synthetic-private-state" })).toEqual({ state: "[REDACTED]" });
  });
});
