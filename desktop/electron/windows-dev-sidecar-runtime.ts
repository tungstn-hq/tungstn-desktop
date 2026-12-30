import fs from "fs";
import path from "path";

const runtimeRootDirectoryName = ".tungstn-sidecar-runtime";
const systemHelperBinaryName = "tungstn-system-helper.exe";
const videoWorkerBinaryName = "tungstn-video-worker.exe";
const decodeWorkerBinaryName = "tungstn-video-decode-worker.exe";
const nativeVideoFfmpegDirectoryName = "native-video-ffmpeg";
const nativeVideoFfmpegBinDirectoryName = "bin";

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
  existsSync?(targetPath: string): boolean;
  mkdirSync(directory: string, options: { recursive: true }): unknown;
  readdirSync?(directory: string): string[];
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

    const buildDirectory = path.win32.dirname(paths.builtSidecarPath);
    const builtFfmpegBinDirectory = path.win32.join(
      buildDirectory,
      nativeVideoFfmpegDirectoryName,
      nativeVideoFfmpegBinDirectoryName,
    );
    if (
      fileSystem.existsSync?.(builtFfmpegBinDirectory) &&
      fileSystem.readdirSync
    ) {
      const dllEntries = fileSystem
        .readdirSync(builtFfmpegBinDirectory)
        .filter((entry) => entry.toLowerCase().endsWith(".dll"));
      if (dllEntries.length > 0) {
        const runtimeFfmpegBinDirectory = path.win32.join(
          paths.runtimeDirectory,
          nativeVideoFfmpegDirectoryName,
          nativeVideoFfmpegBinDirectoryName,
        );
        fileSystem.mkdirSync(runtimeFfmpegBinDirectory, { recursive: true });
        for (const entry of dllEntries) {
          fileSystem.copyFileSync(
            path.win32.join(builtFfmpegBinDirectory, entry),
            path.win32.join(runtimeFfmpegBinDirectory, entry),
          );
        }
      }
    }
  } catch (error) {
    fileSystem.rmSync(paths.runtimeDirectory, {
      recursive: true,
      force: true,
    });
    throw error;
  }

  return paths;
}
