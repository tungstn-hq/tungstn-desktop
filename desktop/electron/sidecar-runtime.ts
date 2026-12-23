import { randomUUID } from "crypto";
import fs from "fs";
import path from "path";
import { resolveSidecarPath } from "./sidecar-path";
import { stageWindowsDevSidecar } from "./windows-dev-sidecar-runtime";

const MAC_DEV_SIDECAR_BUNDLE_NAME = "Tungstn Node Dev.app";
const MAC_SIDECAR_BUNDLE_NAME = "Tungstn Node.app";
const MAC_DEV_SIDECAR_READY_MARKER = ".tungstn-node-dev-bundle.ready";
const WINDOWS_CLEANUP_RETRY_DELAY_MS = 100;
const WINDOWS_CLEANUP_MAX_ATTEMPTS = 30;

interface SidecarRuntimeOptions {
  dirname: string;
  isDev: boolean;
  resourcesPath: string;
}

interface SidecarRuntime {
  getSidecarPath: () => string;
  getWatchPath: () => string;
  cleanupSidecarPath: (sidecarPath: string) => void;
}

export function createSidecarRuntime({
  dirname,
  isDev,
  resourcesPath,
}: SidecarRuntimeOptions): SidecarRuntime {
  const windowsRuntimeDirectories = new Map<string, string>();
  const getBuiltSidecarPath = () =>
    resolveSidecarPath({
      isDev,
      platform: process.platform,
      dirname,
      resourcesPath,
      sidecarBinaryName:
        process.platform === "win32" ? "tungstn-node.exe" : "tungstn-node",
      macDevSidecarBundleName: MAC_DEV_SIDECAR_BUNDLE_NAME,
      macSidecarBundleName: MAC_SIDECAR_BUNDLE_NAME,
    });

  const getSidecarPath = () => {
    const builtSidecarPath = getBuiltSidecarPath();
    if (!isDev || process.platform !== "win32") return builtSidecarPath;

    const runtimePaths = stageWindowsDevSidecar(builtSidecarPath, randomUUID());
    windowsRuntimeDirectories.set(
      runtimePaths.runtimeSidecarPath,
      runtimePaths.runtimeDirectory,
    );
    return runtimePaths.runtimeSidecarPath;
  };

  const cleanupSidecarPath = (sidecarPath: string, attempt = 1): void => {
    if (!isDev || process.platform !== "win32") return;
    const runtimeDirectory = windowsRuntimeDirectories.get(sidecarPath);
    if (!runtimeDirectory) return;

    try {
      fs.rmSync(runtimeDirectory, { recursive: true, force: true });
      windowsRuntimeDirectories.delete(sidecarPath);
    } catch (error) {
      if (attempt < WINDOWS_CLEANUP_MAX_ATTEMPTS) {
        setTimeout(
          () => cleanupSidecarPath(sidecarPath, attempt + 1),
          WINDOWS_CLEANUP_RETRY_DELAY_MS,
        );
        return;
      }
      console.warn("[sidecar] Failed to remove dev runtime directory:", error);
    }
  };

  const getWatchPath = () => {
    if (isDev && process.platform === "darwin") {
      return path.join(dirname, "../../target/debug", MAC_DEV_SIDECAR_READY_MARKER);
    }
    return getBuiltSidecarPath();
  };

  return { getSidecarPath, getWatchPath, cleanupSidecarPath };
}
