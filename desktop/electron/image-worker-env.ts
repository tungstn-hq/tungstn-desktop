import { existsSync } from "node:fs";
import path from "node:path";

export const LINUX_SHARP_AUDIT_FILENAME = "tungstn-sharp-audit.so";

export interface ImageWorkerEnvOptions {
  platform?: NodeJS.Platform;
  isPackaged?: boolean;
  electronDir?: string;
  resourcesPath?: string;
  requireExists?: boolean;
}

function isPathInsidePosix(baseDir: string, candidatePath: string): boolean {
  const base = path.posix.resolve(baseDir);
  const candidate = path.posix.resolve(candidatePath);
  const relative = path.posix.relative(base, candidate);
  return relative.length === 0 || (!relative.startsWith("..") && !path.posix.isAbsolute(relative));
}

export function resolveLinuxSharpAuditPath(options: ImageWorkerEnvOptions = {}): string {
  const isPackaged = options.isPackaged === true;
  if (isPackaged) {
    const resourcesPath = options.resourcesPath;
    if (typeof resourcesPath !== "string" || resourcesPath.length === 0) {
      throw new Error("Missing process.resourcesPath for packaged Linux sharp isolation library");
    }
    if (!path.posix.isAbsolute(resourcesPath)) {
      throw new Error("Packaged Linux sharp isolation library resourcesPath must be absolute");
    }
    const auditPath = path.posix.resolve(resourcesPath, LINUX_SHARP_AUDIT_FILENAME);
    if (!isPathInsidePosix(resourcesPath, auditPath)) {
      throw new Error("Packaged Linux sharp isolation library resolved outside process.resourcesPath");
    }
    return auditPath;
  }

  const electronDir = options.electronDir ?? __dirname;
  if (!path.posix.isAbsolute(electronDir)) {
    throw new Error("Linux sharp isolation library electronDir must be absolute");
  }
  const debugPath = path.posix.resolve(electronDir, "../../target/debug", LINUX_SHARP_AUDIT_FILENAME);
  if (existsSync(debugPath)) return debugPath;
  const releasePath = path.posix.resolve(electronDir, "../../target/release", LINUX_SHARP_AUDIT_FILENAME);
  if (existsSync(releasePath)) return releasePath;
  return debugPath;
}

/**
 * Returns the minimal environment for isolated image-processing utility processes.
 *
 * Non-Linux platforms receive an empty environment `{}`. On Linux, Electron links
 * the host system's libglib/libgobject globally, which collides with sharp's
 * embedded GLib inside libvips-cpp.so; passing `LD_AUDIT` isolates sharp's PLT
 * symbol bindings without leaking any host environment variables.
 */
export function imageWorkerEnv(options: ImageWorkerEnvOptions = {}): Record<string, string> {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") return {};

  const auditPath = resolveLinuxSharpAuditPath(options);
  if (
    !path.posix.isAbsolute(auditPath)
    || auditPath.includes(":")
    || auditPath.includes("$")
    || auditPath.includes("\0")
  ) {
    throw new Error("Linux sharp isolation library path must be an absolute path without ':', '$', or NUL");
  }

  const requireExists = options.requireExists ?? Boolean(process.versions.electron);
  if (requireExists && !existsSync(auditPath)) {
    throw new Error(
      `Missing Linux sharp isolation library at ${auditPath}. Build it with: node desktop/scripts/build-linux-sharp-audit.mjs`,
    );
  }

  return { LD_AUDIT: auditPath };
}
