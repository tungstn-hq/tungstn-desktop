/** Private, versioned stdio startup failure envelope. Never contains paths, account IDs, or secrets. */
export type SidecarStartupErrorCode =
  | "bootstrap_failed"
  | "profile_locked"
  | "key_mismatch"
  | "database_readonly"
  | "database_corrupt"
  | "database_error"
  | "storage_permissions"
  | "storage_error";

export interface SidecarStartupErrorReport {
  version: 1;
  code: SidecarStartupErrorCode;
  sqlite_code?: number;
}

export interface SidecarStartupFailure {
  report: SidecarStartupErrorReport | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  spawnErrorCode?: string;
}

export interface NativeProfileFailureDescription {
  title: string;
  message: string;
  detail: string;
  logReason: string;
  retryable: boolean;
}

const VALID_STARTUP_ERROR_CODES: ReadonlySet<string> = new Set<SidecarStartupErrorCode>([
  "bootstrap_failed",
  "profile_locked",
  "key_mismatch",
  "database_readonly",
  "database_corrupt",
  "database_error",
  "storage_permissions",
  "storage_error",
]);

export function parseStartupErrorReport(value: Record<string, unknown>): SidecarStartupErrorReport | null {
  if (value.version !== 1 || typeof value.code !== "string" || !VALID_STARTUP_ERROR_CODES.has(value.code)) {
    return null;
  }
  const sqliteCode = value.sqlite_code;
  if (sqliteCode !== undefined && (typeof sqliteCode !== "number" || !Number.isInteger(sqliteCode))) {
    return null;
  }
  return {
    version: 1,
    code: value.code as SidecarStartupErrorCode,
    ...(sqliteCode !== undefined ? { sqlite_code: sqliteCode } : {}),
  };
}

function sqliteCodeSuffix(report: SidecarStartupErrorReport): string {
  return report.sqlite_code !== undefined ? ` (SQLite code ${report.sqlite_code})` : "";
}

export function describeNativeProfileFailure(
  failure: SidecarStartupFailure | null,
): NativeProfileFailureDescription {
  const report = failure?.report ?? null;
  if (report) {
    const sqliteSuffix = sqliteCodeSuffix(report);
    switch (report.code) {
      case "profile_locked":
        return {
          title: "Tungstn profile is already in use",
          message: "Another Tungstn instance is currently using this profile.",
          detail: "Close any other running Tungstn windows or background processes, then click Retry or restart Tungstn.",
          logReason: "profile_locked",
          retryable: true,
        };
      case "key_mismatch":
        return {
          title: "Could not unlock account storage",
          message: "The encryption key from your system credential store does not match this Tungstn profile.",
          detail: "Check that the right operating-system keyring is unlocked and that this profile was not copied from another user or machine, then restart Tungstn.",
          logReason: "key_mismatch",
          retryable: false,
        };
      case "database_readonly":
        return {
          title: "Account database is read-only",
          message: "Tungstn could not open or recover a local account database because it is read-only.",
          detail: `Check that your user account can read and write the Tungstn data directory and database files${sqliteSuffix}, then click Retry or restart Tungstn.`,
          logReason: "database_readonly",
          retryable: true,
        };
      case "database_corrupt":
        return {
          title: "Account database could not be opened",
          message: "A local Tungstn database failed integrity verification or appears damaged.",
          detail: `Check the app log for details${sqliteSuffix}. Do not delete journal files while another instance is running.`,
          logReason: "database_corrupt",
          retryable: false,
        };
      case "database_error":
        return {
          title: "Account database could not be opened",
          message: "Tungstn could not initialize its local encrypted database.",
          detail: `Close other Tungstn instances using this profile and check the app log for details${sqliteSuffix}, then click Retry or restart Tungstn.`,
          logReason: "database_error",
          retryable: true,
        };
      case "storage_permissions":
        return {
          title: "Profile permissions error",
          message: "Tungstn could not verify ownership or permissions on its local profile directory.",
          detail: "Check that your user account owns the Tungstn profile directory and can read and write to it, then click Retry or restart Tungstn.",
          logReason: "storage_permissions",
          retryable: true,
        };
      case "bootstrap_failed":
        return {
          title: "Could not initialize account storage",
          message: "The local Tungstn service did not receive a valid startup key.",
          detail: "Click Retry or restart Tungstn. If the problem persists, check the app log for details.",
          logReason: "bootstrap_failed",
          retryable: true,
        };
      case "storage_error":
        return {
          title: "Could not open account storage",
          message: "Tungstn encountered a local storage error while opening your account profile.",
          detail: "Close other Tungstn instances using this profile, check its permissions and the app log, then click Retry or restart Tungstn.",
          logReason: "storage_error",
          retryable: true,
        };
    }
  }

  if (failure?.spawnErrorCode === "ENOENT") {
    return {
      title: "Tungstn service binary missing",
      message: "Tungstn could not launch its local service binary (tungstn-node).",
      detail: "In development, run `cargo build -p tungstn-node` first. In a packaged build, reinstall Tungstn.",
      logReason: "spawn_enoent",
      retryable: true,
    };
  }

  if (failure?.exitCode !== null && failure?.exitCode !== undefined) {
    return {
      title: "Could not open account storage",
      message: `The local Tungstn service exited unexpectedly (code ${failure.exitCode}) while opening your account profile.`,
      detail: "Close other Tungstn instances using this profile, check its permissions and the app log, then click Retry or restart Tungstn.",
      logReason: `sidecar_exit_${failure.exitCode}`,
      retryable: true,
    };
  }

  if (failure?.signal) {
    return {
      title: "Could not open account storage",
      message: `The local Tungstn service stopped unexpectedly (${failure.signal}) while opening your account profile.`,
      detail: "Check the app log for details, then click Retry or restart Tungstn.",
      logReason: `sidecar_signal_${failure.signal}`,
      retryable: true,
    };
  }

  return {
    title: "Could not open account storage",
    message: "Tungstn could not open your local account profile.",
    detail: "Close other Tungstn instances using this profile, check its permissions and the app log, then click Retry or restart Tungstn.",
    logReason: "storage_unavailable",
    retryable: true,
  };
}
