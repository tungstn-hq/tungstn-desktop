import fs from "fs";
import path from "path";

export interface AppCommandManifestEntry {
  id: string;
  title: string;
  domain: string;
  globalShortcut?: {
    description: string;
    preferredTrigger: string;
  };
}

export function getAppCommandManifestPath(baseDir = __dirname): string {
  return path.join(baseDir, "../shared/app-command-manifest.json");
}

function isManifestEntry(value: unknown): value is AppCommandManifestEntry {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.id !== "string" ||
    typeof candidate.title !== "string" ||
    typeof candidate.domain !== "string"
  ) {
    return false;
  }
  if (candidate.globalShortcut === undefined) return true;
  if (
    typeof candidate.globalShortcut !== "object" ||
    candidate.globalShortcut === null
  )
    return false;
  const shortcut = candidate.globalShortcut as Record<string, unknown>;
  return (
    typeof shortcut.description === "string" &&
    typeof shortcut.preferredTrigger === "string"
  );
}

export function loadAppCommandManifest(
  manifestPath = getAppCommandManifestPath(),
): AppCommandManifestEntry[] {
  const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
  if (!Array.isArray(parsed) || !parsed.every(isManifestEntry)) {
    throw new Error(`Invalid app command manifest: ${manifestPath}`);
  }
  return parsed;
}

export function createCommandValidator(
  entries: readonly AppCommandManifestEntry[],
): (commandId: string) => boolean {
  const ids = new Set(entries.map((entry) => entry.id));
  return (commandId: string) => ids.has(commandId);
}

export function normalizeAppCommandId(
  commandId: string,
  entries: readonly AppCommandManifestEntry[],
): string | null {
  const ids = new Set(entries.map((entry) => entry.id));
  if (ids.has(commandId)) return commandId;

  for (let index = 0; index < commandId.length; index += 1) {
    if (commandId[index] !== ":") continue;
    const candidate = commandId.slice(index + 1);
    if (ids.has(candidate)) return candidate;
  }

  return null;
}

export function parseCommandArg(argv: readonly string[]): string | null {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--command") {
      const value = argv[index + 1];
      return value && !value.startsWith("--") ? value : null;
    }
    if (arg?.startsWith("--command=")) {
      const value = arg.slice("--command=".length);
      return value.length > 0 ? value : null;
    }
  }
  return null;
}
