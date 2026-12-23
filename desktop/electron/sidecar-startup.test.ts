import { describe, expect, it } from "vitest";
import { describeNativeProfileFailure, parseStartupErrorReport } from "./sidecar-startup";

describe("sidecar startup failure parsing and descriptions", () => {
  it("accepts valid v1 startup error reports with or without sqlite_code", () => {
    expect(parseStartupErrorReport({ type: "startup_error", version: 1, code: "profile_locked" }))
      .toEqual({ version: 1, code: "profile_locked" });
    expect(parseStartupErrorReport({
      type: "startup_error",
      version: 1,
      code: "database_readonly",
      sqlite_code: 776,
    })).toEqual({ version: 1, code: "database_readonly", sqlite_code: 776 });
  });

  it.each([
    { version: 2, code: "profile_locked" },
    { version: 1, code: "unknown_code" },
    { version: 1, code: "database_readonly", sqlite_code: "776" },
    { version: 1, code: "database_readonly", sqlite_code: 776.5 },
    { version: 1 },
  ])("rejects malformed startup error reports: %j", (payload) => {
    expect(parseStartupErrorReport(payload)).toBeNull();
  });

  it("describes structured storage errors clearly without blaming OS credential storage", () => {
    const locked = describeNativeProfileFailure({
      report: { version: 1, code: "profile_locked" },
      exitCode: 1,
      signal: null,
    });
    expect(locked.title).toContain("already in use");
    expect(locked.retryable).toBe(true);
    expect(locked.logReason).toBe("profile_locked");

    const readonly = describeNativeProfileFailure({
      report: { version: 1, code: "database_readonly", sqlite_code: 776 },
      exitCode: 1,
      signal: null,
    });
    expect(readonly.title).toContain("read-only");
    expect(readonly.detail).toContain("SQLite code 776");
    expect(readonly.retryable).toBe(true);
    expect(readonly.title).not.toContain("Secure storage");

    const keyMismatch = describeNativeProfileFailure({
      report: { version: 1, code: "key_mismatch" },
      exitCode: 1,
      signal: null,
    });
    expect(keyMismatch.title).toContain("unlock");
    expect(keyMismatch.retryable).toBe(false);

    const corrupt = describeNativeProfileFailure({
      report: { version: 1, code: "database_corrupt", sqlite_code: 11 },
      exitCode: 1,
      signal: null,
    });
    expect(corrupt.detail).toContain("SQLite code 11");
    expect(corrupt.retryable).toBe(false);
  });

  it("describes spawn ENOENT, unexpected exit codes, signals, and unknown failures", () => {
    const enoent = describeNativeProfileFailure({
      report: null,
      exitCode: null,
      signal: null,
      spawnErrorCode: "ENOENT",
    });
    expect(enoent.title).toContain("binary missing");
    expect(enoent.detail).toContain("cargo build -p tungstn-node");
    expect(enoent.retryable).toBe(true);

    const exit = describeNativeProfileFailure({
      report: null,
      exitCode: 1,
      signal: null,
    });
    expect(exit.message).toContain("code 1");
    expect(exit.logReason).toBe("sidecar_exit_1");

    const signal = describeNativeProfileFailure({
      report: null,
      exitCode: null,
      signal: "SIGABRT",
    });
    expect(signal.message).toContain("SIGABRT");
    expect(signal.logReason).toBe("sidecar_signal_SIGABRT");

    const unknown = describeNativeProfileFailure(null);
    expect(unknown.logReason).toBe("storage_unavailable");
    expect(unknown.retryable).toBe(true);
  });
});
