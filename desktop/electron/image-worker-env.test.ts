import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  imageWorkerEnv,
  LINUX_SHARP_AUDIT_FILENAME,
  resolveLinuxSharpAuditPath,
} from "./image-worker-env";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "tungstn-image-worker-env-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("imageWorkerEnv", () => {
  it("returns an empty environment on macOS and Windows", () => {
    expect(imageWorkerEnv({ platform: "darwin", isPackaged: false, electronDir: "/app/electron-dist" })).toEqual({});
    expect(imageWorkerEnv({ platform: "darwin", isPackaged: true, resourcesPath: "/app/resources" })).toEqual({});
    expect(imageWorkerEnv({ platform: "win32", isPackaged: false, electronDir: "/app/electron-dist" })).toEqual({});
    expect(imageWorkerEnv({ platform: "win32", isPackaged: true, resourcesPath: "/app/resources" })).toEqual({});
  });

  it("sets only LD_AUDIT on Linux for packaged builds", () => {
    expect(
      imageWorkerEnv({
        platform: "linux",
        isPackaged: true,
        resourcesPath: "/opt/tungstn/resources",
        requireExists: false,
      }),
    ).toEqual({
      LD_AUDIT: `/opt/tungstn/resources/${LINUX_SHARP_AUDIT_FILENAME}`,
    });
  });

  it("resolves target/debug in dev and falls back to target/release when only release exists", () => {
    const root = createTempDir();
    const electronDir = path.join(root, "desktop/electron-dist");
    const debugSo = path.join(root, "target/debug", LINUX_SHARP_AUDIT_FILENAME);
    const releaseSo = path.join(root, "target/release", LINUX_SHARP_AUDIT_FILENAME);
    mkdirSync(electronDir, { recursive: true });
    mkdirSync(path.dirname(releaseSo), { recursive: true });
    writeFileSync(releaseSo, "stub");

    if (process.platform === "linux") {
      expect(
        resolveLinuxSharpAuditPath({
          isPackaged: false,
          electronDir,
        }),
      ).toBe(releaseSo);

      mkdirSync(path.dirname(debugSo), { recursive: true });
      writeFileSync(debugSo, "stub");
      expect(
        imageWorkerEnv({
          platform: "linux",
          isPackaged: false,
          electronDir,
          requireExists: true,
        }),
      ).toEqual({
        LD_AUDIT: debugSo,
      });
    } else {
      expect(
        resolveLinuxSharpAuditPath({
          isPackaged: false,
          electronDir: "/repo/desktop/electron-dist",
        }),
      ).toBe(`/repo/target/debug/${LINUX_SHARP_AUDIT_FILENAME}`);
    }
  });

  it("rejects missing or relative paths, special LD_AUDIT characters, and missing binary when required", () => {
    expect(() =>
      imageWorkerEnv({
        platform: "linux",
        isPackaged: true,
        resourcesPath: "",
        requireExists: false,
      }),
    ).toThrow("Missing process.resourcesPath");

    expect(() =>
      imageWorkerEnv({
        platform: "linux",
        isPackaged: true,
        resourcesPath: "relative/resources",
        requireExists: false,
      }),
    ).toThrow("resourcesPath must be absolute");

    expect(() =>
      imageWorkerEnv({
        platform: "linux",
        isPackaged: false,
        electronDir: "relative/electron-dist",
        requireExists: false,
      }),
    ).toThrow("electronDir must be absolute");

    expect(() =>
      imageWorkerEnv({
        platform: "linux",
        isPackaged: true,
        resourcesPath: "/opt/bad:path/resources",
        requireExists: false,
      }),
    ).toThrow("without ':', '$', or NUL");

    expect(() =>
      imageWorkerEnv({
        platform: "linux",
        isPackaged: true,
        resourcesPath: "/opt/$ORIGIN/resources",
        requireExists: false,
      }),
    ).toThrow("without ':', '$', or NUL");

    expect(() =>
      imageWorkerEnv({
        platform: "linux",
        isPackaged: true,
        resourcesPath: "/opt/bad\0path/resources",
        requireExists: false,
      }),
    ).toThrow("without ':', '$', or NUL");

    expect(() =>
      imageWorkerEnv({
        platform: "linux",
        isPackaged: true,
        resourcesPath: "/nonexistent/tungstn-missing-audit-dir",
        requireExists: true,
      }),
    ).toThrow("Missing Linux sharp isolation library");
  });
});
