import { describe, expect, it } from "vitest";
import { CoreCommandError, rethrowCommandError } from "./common";

describe("command error transport", () => {
  it.each(["InvalidRecoveryKey", "future_code"])("preserves recognized recovery codes and rejects unknown code %s", (code) => {
    let caught: unknown;
    try { rethrowCommandError({ kind: "Other", code, message: "Recovery failed" }); }
    catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(CoreCommandError);
    expect((caught as CoreCommandError).code).toBe(code === "InvalidRecoveryKey" ? code : null);
  });
});
