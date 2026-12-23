import {
  app,
  dialog,
  ipcMain,
  type BrowserWindow,
  type IpcMainInvokeEvent,
} from "electron";
import fs from "fs";
import { randomUUID } from "node:crypto";
import path from "path";
import { registerAllowedIpcHandler } from "./ipc-allowlist";
import {
  MAX_CUSTOM_AUDIO_FILE_BYTES,
  isAllowedCustomAudioFile,
} from "./security";

interface NotificationFileServiceOptions {
  getMainWindow: () => BrowserWindow | null;
  isTrustedIpcSender: (event: IpcMainInvokeEvent) => boolean;
}

const CUSTOM_AUDIO_ID_PATTERN =
  /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.(?:ogg|mp3|wav|flac|m4a)$/;
const CUSTOM_SOUND_PREF_PATTERN =
  /^custom:([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.(?:ogg|mp3|wav|flac|m4a))(?:[?]|$)/;

/**
 * Deletes custom notification audio files in `userData/notification-sounds/` that are no longer
 * referenced by any remaining global or account-scoped entry in `coreDataDir/preferences.json`.
 *
 * Fails safe if `preferences.json` is missing, unreadable, or malformed JSON so active accounts'
 * custom sounds are never deleted when references cannot be verified.
 */
export async function pruneOrphanedNotificationSounds(
  userDataDir: string,
  coreDataDir: string,
): Promise<void> {
  const preferencesPath = path.join(coreDataDir, "preferences.json");
  let rawPreferences: string;
  try {
    rawPreferences = await fs.promises.readFile(preferencesPath, "utf8");
  } catch {
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawPreferences);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return;
  }

  const referencedIds = new Set<string>();
  for (const value of Object.values(parsed as Record<string, unknown>)) {
    if (typeof value !== "string") continue;
    const match = CUSTOM_SOUND_PREF_PATTERN.exec(value);
    if (match?.[1]) referencedIds.add(match[1]);
  }

  const soundsDir = path.join(userDataDir, "notification-sounds");
  let dirStats: fs.Stats;
  try {
    dirStats = await fs.promises.lstat(soundsDir);
  } catch {
    return;
  }
  if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) {
    return;
  }

  let entries: string[];
  try {
    entries = await fs.promises.readdir(soundsDir);
  } catch {
    return;
  }

  for (const name of entries) {
    if (!CUSTOM_AUDIO_ID_PATTERN.test(name) || referencedIds.has(name)) continue;
    const entryPath = path.join(soundsDir, name);
    try {
      const stats = await fs.promises.lstat(entryPath);
      if (!stats.isFile() || stats.isSymbolicLink()) continue;
      await fs.promises.rm(entryPath, { force: true });
    } catch {
      // Best-effort cleanup of orphaned sound files.
    }
  }
}

export function notificationAudioMimeType(filePath: string): string | null {
  const extension = path.extname(filePath).toLowerCase();

  switch (extension) {
    case ".ogg":
      return "audio/ogg";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".flac":
      return "audio/flac";
    case ".m4a":
      return "audio/mp4";
    default:
      return null;
  }
}

export class NotificationFileService {
  private readonly getMainWindow: () => BrowserWindow | null;
  private readonly isTrustedIpcSender: (event: IpcMainInvokeEvent) => boolean;

  constructor(options: NotificationFileServiceOptions) {
    this.getMainWindow = options.getMainWindow;
    this.isTrustedIpcSender = options.isTrustedIpcSender;
  }

  registerIpc(): void {
    registerAllowedIpcHandler(
      (allowedChannel, allowedListener) => {
        ipcMain.handle(allowedChannel, allowedListener);
      },
      "select-audio-file",
      async (event) => {
        this.assertTrustedIpcSender(event);
        return this.selectAudioFile();
      },
    );

    registerAllowedIpcHandler(
      (allowedChannel, allowedListener) => {
        ipcMain.handle(allowedChannel, allowedListener);
      },
      "read-audio-file-as-data-url",
      async (event, rawPath: unknown) => {
        this.assertTrustedIpcSender(event);
        return this.readAudioFileAsDataUrl(rawPath);
      },
    );
  }

  private assertTrustedIpcSender(event: IpcMainInvokeEvent): void {
    if (!this.isTrustedIpcSender(event)) {
      throw new Error("Blocked IPC call from untrusted sender");
    }
  }

  private async selectAudioFile(): Promise<{ path: string; name: string } | null> {
    const mainWindow = this.getMainWindow();
    if (!mainWindow) return null;

    const result = await dialog.showOpenDialog(mainWindow, {
      title: "Select notification sound",
      properties: ["openFile"],
      filters: [
        { name: "Audio", extensions: ["ogg", "mp3", "wav", "flac", "m4a"] },
      ],
    });

    if (result.canceled) return null;
    const filePath = result.filePaths[0];
    if (!filePath || !isAllowedCustomAudioFile(filePath)) {
      throw new Error("Unsupported audio file type");
    }

    const bytes = await readBoundedAudioFile(filePath);
    const directory = path.join(app.getPath("userData"), "notification-sounds");
    await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await fs.promises.lstat(directory)).isDirectory()) throw new Error("Invalid sound library");
    const id = randomUUID() + path.extname(filePath).toLowerCase();
    await fs.promises.writeFile(path.join(directory, id), bytes, { flag: "wx", mode: 0o600 });
    return { path: id, name: path.basename(filePath) };
  }

  private async readAudioFileAsDataUrl(id: unknown): Promise<string> {
    if (typeof id !== "string" || !CUSTOM_AUDIO_ID_PATTERN.test(id)) {
      throw new Error("Select a notification sound from the file picker");
    }
    const directory = path.join(app.getPath("userData"), "notification-sounds");
    if (!(await fs.promises.lstat(directory)).isDirectory()) throw new Error("Invalid sound library");
    const bytes = await readBoundedAudioFile(path.join(directory, id));
    return `data:${notificationAudioMimeType(id)};base64,${bytes.toString("base64")}`;
  }
}

async function readBoundedAudioFile(filePath: string): Promise<Buffer> {
  const before = await fs.promises.lstat(filePath);
  if (!before.isFile() || before.size > MAX_CUSTOM_AUDIO_FILE_BYTES) throw new Error("Invalid audio file");
  const file = await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const stats = await file.stat();
    if (!stats.isFile() || stats.ino !== before.ino || stats.dev !== before.dev || stats.size > MAX_CUSTOM_AUDIO_FILE_BYTES) {
      throw new Error("Invalid audio file");
    }
    const bytes = Buffer.alloc(stats.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return bytes.subarray(0, offset);
  } finally { await file.close(); }
}
