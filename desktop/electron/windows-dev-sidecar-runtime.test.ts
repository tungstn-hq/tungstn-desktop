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

  it("copies native-video-ffmpeg/bin DLLs into the runtime directory when present", () => {
    const operations: string[] = [];
    const builtFfmpegBinDir = String.raw`C:\repo\target\debug\native-video-ffmpeg\bin`;
    const fileSystem = {
      existsSync(targetPath: string) {
        return targetPath === builtFfmpegBinDir;
      },
      readdirSync(directory: string) {
        expect(directory).toBe(builtFfmpegBinDir);
        return ["avcodec-62.dll", "avutil-60.dll", "README.txt"];
      },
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
    const runtimeFfmpegBinDir = path.win32.join(
      paths.runtimeDirectory,
      "native-video-ffmpeg",
      "bin",
    );

    expect(operations).toEqual([
      `mkdir:${paths.runtimeDirectory}`,
      `copy:${paths.builtHelperPath}->${paths.runtimeHelperPath}`,
      `copy:${paths.builtVideoWorkerPath}->${paths.runtimeVideoWorkerPath}`,
      `copy:${paths.builtDecodeWorkerPath}->${paths.runtimeDecodeWorkerPath}`,
      `copy:${paths.builtSidecarPath}->${paths.runtimeSidecarPath}`,
      `mkdir:${runtimeFfmpegBinDir}`,
      `copy:${path.win32.join(builtFfmpegBinDir, "avcodec-62.dll")}->${path.win32.join(runtimeFfmpegBinDir, "avcodec-62.dll")}`,
      `copy:${path.win32.join(builtFfmpegBinDir, "avutil-60.dll")}->${path.win32.join(runtimeFfmpegBinDir, "avutil-60.dll")}`,
    ]);
  });

  it("cleanly skips copying native-video-ffmpeg/bin when absent", () => {
    const operations: string[] = [];
    const fileSystem = {
      existsSync() {
        return false;
      },
      readdirSync() {
        throw new Error("readdirSync should not be called when bin directory is absent");
      },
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
