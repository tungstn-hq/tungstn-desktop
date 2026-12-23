import { describe, expect, it } from "vitest";
import path from "path";
import {
  assertPackagedSidecarPath,
  resolveSidecarPath,
} from "./sidecar-path";

const common = {
  sidecarBinaryName: "tungstn-node",
  macDevSidecarBundleName: "Tungstn Node Dev.app",
  macSidecarBundleName: "Tungstn Node.app",
};

describe("sidecar path resolution", () => {
  it("resolves packaged linux sidecars under resourcesPath", () => {
    const resourcesPath = "/opt/Tungstn/resources";
    const sidecarPath = resolveSidecarPath({
      ...common,
      isDev: false,
      platform: "linux",
      dirname: "/opt/Tungstn/resources/app.asar/electron-dist",
      resourcesPath,
    });

    expect(sidecarPath).toBe("/opt/Tungstn/resources/tungstn-node");
    expect(path.posix.relative(resourcesPath, sidecarPath)).toBe("tungstn-node");
  });

  it("resolves packaged macOS sidecars under resourcesPath", () => {
    const resourcesPath = "/Applications/Tungstn.app/Contents/Resources";
    const sidecarPath = resolveSidecarPath({
      ...common,
      isDev: false,
      platform: "darwin",
      dirname: "/Applications/Tungstn.app/Contents/Resources/app.asar/electron-dist",
      resourcesPath,
    });

    expect(path.posix.relative(resourcesPath, sidecarPath)).toBe(
      "Tungstn Node.app/Contents/MacOS/tungstn-node",
    );
  });

  it("resolves packaged Windows sidecars under resourcesPath", () => {
    const resourcesPath = String.raw`C:\Program Files\Tungstn\resources`;
    const sidecarPath = resolveSidecarPath({
      ...common,
      isDev: false,
      platform: "win32",
      dirname: String.raw`C:\Program Files\Tungstn\resources\app.asar\electron-dist`,
      resourcesPath,
      sidecarBinaryName: "tungstn-node.exe",
    });

    expect(path.win32.relative(resourcesPath, sidecarPath)).toBe("tungstn-node.exe");
  });

  it("rejects packaged sidecar paths outside resourcesPath", () => {
    expect(() => assertPackagedSidecarPath(
      "/opt/Tungstn/resources",
      "/tmp/tungstn-node",
      "linux",
    )).toThrow("Packaged sidecar path resolved outside process.resourcesPath");
  });

  it("keeps explicit dev-mode target/debug sidecar paths", () => {
    const sidecarPath = resolveSidecarPath({
      ...common,
      isDev: true,
      platform: "linux",
      dirname: "/repo/desktop/electron-dist",
      resourcesPath: "/unused",
    });

    expect(sidecarPath).toBe("/repo/target/debug/tungstn-node");
  });
});
