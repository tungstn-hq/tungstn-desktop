import { describe, expect, it } from "vitest";
import { formatSanitizedError } from "./error-log";

describe("formatSanitizedError", () => {
  it("preserves concise domain error messages without sensitive paths", () => {
    expect(formatSanitizedError(new Error("Staged macOS app.asar is missing or empty")))
      .toBe("Error: Staged macOS app.asar is missing or empty");
  });

  it("summarizes Node errno exceptions by code and syscall without leaking paths", () => {
    const err = Object.assign(
      new Error("ENOTEMPTY: directory not empty, rmdir '/Users/alice/Applications/.tungstn-update-123'"),
      { code: "ENOTEMPTY", syscall: "rmdir" },
    );
    expect(formatSanitizedError(err)).toBe("Error: ENOTEMPTY (rmdir)");

    const spawnErr = Object.assign(
      new Error("spawn /Users/alice/bin/helper ENOENT"),
      { code: "ENOENT", syscall: "spawn /Users/alice/bin/helper" },
    );
    expect(formatSanitizedError(spawnErr)).toBe("Error: ENOENT (spawn)");
  });

  it("strips command arguments, paths, and base64 payloads from subprocess errors", () => {
    const codesignErr = Object.assign(
      new Error(
        "Command failed: /usr/bin/codesign --verify --deep --strict /Users/alice/Applications/Tungstn Desktop.app\nnot signed",
      ),
      {
        code: 1,
        cmd: "/usr/bin/codesign --verify --deep --strict /Users/alice/Applications/Tungstn Desktop.app",
      },
    );
    expect(formatSanitizedError(codesignErr)).toBe("Error: codesign failed (code=1)");

    const helperErr = Object.assign(
      new Error("Command failed: C:\\Users\\alice\\tungstn-system-helper.exe install-user-update eyJzZWNyZXQiOiJ4In0="),
      {
        code: 2,
        cmd: "C:\\Users\\alice\\tungstn-system-helper.exe install-user-update eyJzZWNyZXQiOiJ4In0=",
      },
    );
    const formatted = formatSanitizedError(helperErr);
    expect(formatted).toBe("Error: tungstn-system-helper.exe failed (code=2)");
    expect(formatted).not.toContain("alice");
    expect(formatted).not.toContain("eyJzZWNyZXQiOiJ4In0=");

    const signalErr = Object.assign(new Error("killed"), {
      signal: "SIGKILL",
      cmd: "/usr/bin/codesign --verify /Users/alice/App.app",
    });
    expect(formatSanitizedError(signalErr)).toBe("Error: codesign failed (signal=SIGKILL)");

    const codeAndSignalErr = Object.assign(new Error("terminated"), {
      code: 1,
      signal: "SIGTERM",
      cmd: "/usr/bin/ditto -x -k /Users/alice/a.zip /Applications/.tungstn-update-1",
    });
    expect(formatSanitizedError(codeAndSignalErr)).toBe("Error: ditto failed (code=1; signal=SIGTERM)");

    const unknownToolErr = Object.assign(new Error("failed"), {
      code: 2,
      cmd: "/Users/alice/bin/custom-tool --secret foo",
    });
    expect(formatSanitizedError(unknownToolErr)).toBe("Error: subprocess failed (code=2)");

    const unknownDetailErr = Object.assign(new Error("failed"), {
      cmd: "/Users/alice/bin/custom-tool",
    });
    expect(formatSanitizedError(unknownDetailErr)).toBe("Error: subprocess failed (unknown)");
  });

  it("redacts quoted, backtick, bracket/brace/angle, tilde, UNC, and unquoted spaced paths plus URLs", () => {
    const err = new Error(
      "Failed reading '/Users/Alice Smith/Library/Caches/update.zip' and C:\\Users\\bob\\app.exe from https://example.com/path?token=secret\n/Users/alice/second-line",
    );
    const formatted = formatSanitizedError(err);
    expect(formatted).toBe("Error: Failed reading '<path>' and <path> from <url>");
    expect(formatted).not.toContain("Alice");
    expect(formatted).not.toContain("bob");
    expect(formatted).not.toContain("secret");
    expect(formatted).not.toContain("second-line");

    expect(formatSanitizedError(new Error("Open `/Users/Alice Smith/Applications/Tungstn Desktop.app`")))
      .toBe("Error: Open `<path>`");
    expect(formatSanitizedError(new Error("Path [/Users/alice/secret/file.txt] {~/Library/Caches/tungstn/file.zip} </Users/bob/secret>")))
      .toBe("Error: Path [<path>] {<path>} <<path>>");
    expect(formatSanitizedError(new Error("Missing ~/Library/Caches/tungstn/file.zip")))
      .toBe("Error: Missing <path>");
    expect(formatSanitizedError(new Error("Missing ~alice/Library/Application Support/Tungstn Desktop/file.zip")))
      .toBe("Error: Missing <path>");
    expect(formatSanitizedError(new Error("Read /Users/Alice Smith/Applications/Tungstn Desktop.app/Contents/Info.plist")))
      .toBe("Error: Read <path>");
    expect(formatSanitizedError(new Error("Read /Users/Alice Smith/Applications/Tungstn Desktop.app: EACCES")))
      .toBe("Error: Read <path>: EACCES");
    expect(formatSanitizedError(new Error("Read /Users/Alice Smith/Applications/My Cool App.app")))
      .toBe("Error: Read <path>");
    expect(formatSanitizedError(new Error("Read C:\\Users\\Alice Smith\\AppData\\Local\\Tungstn Desktop\\app.exe: EACCES")))
      .toBe("Error: Read <path>: EACCES");
    expect(formatSanitizedError(new Error("Read C:\\Users\\Alice Smith\\AppData\\Local\\Tungstn Desktop\\app.exe while staging")))
      .toBe("Error: Read <path> while staging");
    expect(formatSanitizedError(new Error("Read \\\\server\\share name\\dir name\\file.exe")))
      .toBe("Error: Read <path>");

    const longErr = new Error("x".repeat(300));
    expect(formatSanitizedError(longErr)).toBe(`Error: ${"x".repeat(200)}...`);
  });

  it("enforces strict code and name allowlists and formats code without syscall or cmd", () => {
    const withCode = Object.assign(new Error("bad argument"), { code: "ERR_INVALID_ARG_TYPE" });
    expect(formatSanitizedError(withCode)).toBe("Error (ERR_INVALID_ARG_TYPE): bad argument");

    const emptyMsgWithCode = Object.assign(new Error(""), { code: -13 });
    expect(formatSanitizedError(emptyMsgWithCode)).toBe("Error (-13)");

    const leakyCode = Object.assign(new Error("failed"), { code: "/Users/alice/secret code" });
    expect(formatSanitizedError(leakyCode)).toBe("Error: failed");

    const badName = new Error("boom");
    badName.name = "Bad\nName /Users/alice";
    expect(formatSanitizedError(badName)).toBe("Error: boom");
  });

  it("is total on malformed Error objects and never echoes arbitrary non-Error values", () => {
    const undefinedMessageErr = Object.assign(new Error("boom"), { message: undefined });
    expect(formatSanitizedError(undefinedMessageErr)).toBe("Error");

    const throwingMessageErr = new Error("boom");
    Object.defineProperty(throwingMessageErr, "message", {
      get() {
        throw new Error("getter exploded");
      },
    });
    expect(formatSanitizedError(throwingMessageErr)).toBe("Error");

    const throwingCodeErr = new Error("boom");
    Object.defineProperty(throwingCodeErr, "code", {
      get() {
        throw new Error("code getter exploded");
      },
    });
    expect(formatSanitizedError(throwingCodeErr)).toBe("Error");

    expect(formatSanitizedError("secret token string")).toBe("Unexpected non-Error failure");
    expect(formatSanitizedError({ token: "secret" })).toBe("Unexpected non-Error failure");
    expect(formatSanitizedError(null)).toBe("Unexpected non-Error failure");
  });

  it("runs in linear time without ReDoS on large adversarial inputs", () => {
    const hugeNonUrl = "a".repeat(50_000);
    const hugeUnclosedQuote = "'/" + "a".repeat(50_000);
    const hugeRepeated = "'/a ".repeat(12_500);

    const started = performance.now();
    const out1 = formatSanitizedError(new Error(hugeNonUrl));
    const out2 = formatSanitizedError(new Error(hugeUnclosedQuote));
    const out3 = formatSanitizedError(new Error(hugeRepeated));
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(100);
    expect(out1).toBe(`Error: ${"a".repeat(200)}...`);
    expect(out2).toBe("Error: '<path>");
    expect(out3.length).toBeLessThanOrEqual("Error: ".length + 203);
    expect(out3).not.toContain("/a");
  });
});
