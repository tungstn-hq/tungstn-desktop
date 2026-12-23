import path from "path";
import { describe, expect, it } from "vitest";
import {
  resolveWindowsDevSidecarRuntimePaths,
  stageWindowsDevSidecar,
} from "./windows-dev-sidecar-runtime";

describe("Windows development sidecar runtime", () => {
  it("stages the node and system helper together in an isolated run directory", () => {
    const paths = resolveWindowsDevSidecarRuntimePaths(
      String.raw`C:\repo\target\debug\tungstn-node.exe`,
      "run-id",
    );

    expect(paths).toEqual({
      builtHelperPath: String.raw`C:\repo\target\debug\tungstn-system-helper.exe`,
      builtSidecarPath: String.raw`C:\repo\target\debug\tungstn-node.exe`,
      builtVideoWorkerPath: String.raw`C:\repo\target\debug\tungstn-video-worker.exe`,
      builtDecodeWorkerPath: String.raw`C:\repo\target\debug\tungstn-video-decode-worker.exe`,
      runtimeDirectory: String.raw`C:\repo\target\debug\.tungstn-sidecar-runtime\run-id`,
      runtimeHelperPath: String.raw`C:\repo\target\debug\.tungstn-sidecar-runtime\run-id\tungstn-system-helper.exe`,
      runtimeVideoWorkerPath: String.raw`C:\repo\target\debug\.tungstn-sidecar-runtime\run-id\tungstn-video-worker.exe`,
      runtimeDecodeWorkerPath: String.raw`C:\repo\target\debug\.tungstn-sidecar-runtime\run-id\tungstn-video-decode-worker.exe`,
      runtimeSidecarPath: String.raw`C:\repo\target\debug\.tungstn-sidecar-runtime\run-id\tungstn-node.exe`,
    });
    expect(path.win32.dirname(paths.runtimeHelperPath)).toBe(
      path.win32.dirname(paths.runtimeSidecarPath),
    );
  });

  it("copies both binaries into the planned runtime directory", () => {
    const operations: string[] = [];
    const fileSystem = {
      mkdirSync(directory: string) {
        operations.push(`mkdir:${directory}`);
      },
      copyFileSync(source: string, destination: string) {
        operations.push(`copy:${source}->${destination}`);
      },
      rmSync(directory: string) {
        operations.push(`remove:${directory}`);
      },
    };

    const paths = stageWindowsDevSidecar(
      String.raw`C:\repo\target\debug\tungstn-node.exe`,
      "run-id",
      fileSystem,
    );

    expect(operations).toEqual([
      `mkdir:${paths.runtimeDirectory}`,
      `copy:${paths.builtHelperPath}->${paths.runtimeHelperPath}`,
      `copy:${paths.builtVideoWorkerPath}->${paths.runtimeVideoWorkerPath}`,
      `copy:${paths.builtDecodeWorkerPath}->${paths.runtimeDecodeWorkerPath}`,
      `copy:${paths.builtSidecarPath}->${paths.runtimeSidecarPath}`,
    ]);
  });
});
