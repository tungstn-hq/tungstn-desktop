import fs from "fs";
import path from "path";

const runtimeRootDirectoryName = ".tungstn-sidecar-runtime";
const systemHelperBinaryName = "tungstn-system-helper.exe";
const videoWorkerBinaryName = "tungstn-video-worker.exe";
const decodeWorkerBinaryName = "tungstn-video-decode-worker.exe";

export interface WindowsDevSidecarRuntimePaths {
  builtHelperPath: string;
  builtSidecarPath: string;
  builtVideoWorkerPath: string;
  builtDecodeWorkerPath: string;
  runtimeDirectory: string;
  runtimeHelperPath: string;
  runtimeSidecarPath: string;
  runtimeVideoWorkerPath: string;
  runtimeDecodeWorkerPath: string;
}

interface WindowsDevSidecarRuntimeFileSystem {
  copyFileSync(source: string, destination: string): void;
  mkdirSync(directory: string, options: { recursive: true }): unknown;
  rmSync(directory: string, options: { force: true; recursive: true }): void;
}

export function resolveWindowsDevSidecarRuntimePaths(
  builtSidecarPath: string,
  runtimeId: string,
): WindowsDevSidecarRuntimePaths {
  const buildDirectory = path.win32.dirname(builtSidecarPath);
  const runtimeDirectory = path.win32.join(
    buildDirectory,
    runtimeRootDirectoryName,
    runtimeId,
  );

  return {
    builtHelperPath: path.win32.join(buildDirectory, systemHelperBinaryName),
    builtSidecarPath,
    builtVideoWorkerPath: path.win32.join(buildDirectory, videoWorkerBinaryName),
    builtDecodeWorkerPath: path.win32.join(buildDirectory, decodeWorkerBinaryName),
    runtimeDirectory,
    runtimeHelperPath: path.win32.join(runtimeDirectory, systemHelperBinaryName),
    runtimeVideoWorkerPath: path.win32.join(runtimeDirectory, videoWorkerBinaryName),
    runtimeDecodeWorkerPath: path.win32.join(runtimeDirectory, decodeWorkerBinaryName),
    runtimeSidecarPath: path.win32.join(
      runtimeDirectory,
      path.win32.basename(builtSidecarPath),
    ),
  };
}

export function stageWindowsDevSidecar(
  builtSidecarPath: string,
  runtimeId: string,
  fileSystem: WindowsDevSidecarRuntimeFileSystem = fs,
): WindowsDevSidecarRuntimePaths {
  const paths = resolveWindowsDevSidecarRuntimePaths(
    builtSidecarPath,
    runtimeId,
  );
  fileSystem.mkdirSync(paths.runtimeDirectory, { recursive: true });

  try {
    fileSystem.copyFileSync(paths.builtHelperPath, paths.runtimeHelperPath);
    fileSystem.copyFileSync(paths.builtVideoWorkerPath, paths.runtimeVideoWorkerPath);
    fileSystem.copyFileSync(paths.builtDecodeWorkerPath, paths.runtimeDecodeWorkerPath);
    fileSystem.copyFileSync(paths.builtSidecarPath, paths.runtimeSidecarPath);
  } catch (error) {
    fileSystem.rmSync(paths.runtimeDirectory, {
      recursive: true,
      force: true,
    });
    throw error;
  }

  return paths;
}
