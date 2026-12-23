import { describe, expect, it, vi } from "vitest";
import { notificationAudioMimeType, pruneOrphanedNotificationSounds } from "./notification-files";

describe("notificationAudioMimeType", () => {
  it.each([
    ["sound.ogg", "audio/ogg"],
    ["sound.mp3", "audio/mpeg"],
    ["sound.wav", "audio/wav"],
    ["sound.flac", "audio/flac"],
    ["sound.m4a", "audio/mp4"],
    ["SOUND.MP3", "audio/mpeg"],
  ])("maps %s to %s", (filePath, mimeType) => {
    expect(notificationAudioMimeType(filePath)).toBe(mimeType);
  });

  it("rejects unsupported extensions", () => {
    expect(notificationAudioMimeType("sound.txt")).toBeNull();
  });
});

it("reads only opaque IDs copied from the native picker and rejects symlinks", async () => {
  const fs = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const directory = await fs.mkdtemp(path.join(tmpdir(), "sound-library-"));
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const picked = path.join(directory, "chosen.ogg");
  vi.resetModules();
  vi.doMock("electron", () => ({
    app: { getPath: () => directory },
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [picked] }) },
    ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler) },
  }));
  try {
    await fs.writeFile(picked, "audio");
    const { NotificationFileService } = await import("./notification-files");
    new NotificationFileService({ getMainWindow: () => ({} as import("electron").BrowserWindow), isTrustedIpcSender: () => true }).registerIpc();
    const read = handlers.get("read-audio-file-as-data-url")!;
    await expect(read({}, picked)).rejects.toThrow();
    const choice = await handlers.get("select-audio-file")!({}) as { path: string };
    expect(choice.path).not.toContain("/");
    await expect(read({}, choice.path)).resolves.toBe("data:audio/ogg;base64,YXVkaW8=");
    const dest = path.join(directory, "notification-sounds", choice.path);
    await fs.unlink(dest);
    await fs.symlink(picked, dest);
    await expect(read({}, choice.path)).rejects.toThrow();
  } finally {
    vi.doUnmock("electron");
    await fs.rm(directory, { force: true, recursive: true });
  }
});

describe("pruneOrphanedNotificationSounds", () => {
  it("deletes unreferenced UUID audio files while preserving referenced sounds, non-UUID files, and symlinks", async () => {
    const fs = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const root = await fs.mkdtemp(path.join(tmpdir(), "sound-prune-"));
    const userData = path.join(root, "userData");
    const coreData = path.join(root, "coreData");
    const soundsDir = path.join(userData, "notification-sounds");
    const externalTarget = path.join(root, "external.ogg");

    const orphanId = "11111111-1111-4111-8111-111111111111.ogg";
    const accountRefId = "22222222-2222-4222-8222-222222222222.mp3";
    const globalRefId = "33333333-3333-4333-8333-333333333333.wav";
    const symlinkId = "44444444-4444-4444-8444-444444444444.ogg";
    const foreignFile = "notes.txt";

    try {
      await fs.mkdir(soundsDir, { recursive: true });
      await fs.mkdir(coreData, { recursive: true });
      await fs.writeFile(externalTarget, "keep-external");
      await fs.writeFile(path.join(soundsDir, orphanId), "orphan");
      await fs.writeFile(path.join(soundsDir, accountRefId), "account-sound");
      await fs.writeFile(path.join(soundsDir, globalRefId), "global-sound");
      await fs.writeFile(path.join(soundsDir, foreignFile), "foreign");
      await fs.symlink(externalTarget, path.join(soundsDir, symlinkId));

      await fs.writeFile(
        path.join(coreData, "preferences.json"),
        JSON.stringify({
          "accounts.@bob:example.org.rooms.!room:example.org.notifications.sound.message":
            `custom:${accountRefId}?name=ping.mp3`,
          "notifications.sound.mention": `custom:${globalRefId}`,
          "ui.theme": "dark",
        }),
      );

      await pruneOrphanedNotificationSounds(userData, coreData);

      const remaining = (await fs.readdir(soundsDir)).sort();
      expect(remaining).toEqual([accountRefId, globalRefId, symlinkId, foreignFile].sort());
      expect(await fs.readFile(externalTarget, "utf8")).toBe("keep-external");
    } finally {
      await fs.rm(root, { force: true, recursive: true });
    }
  });

  it("deletes nothing if preferences.json is malformed or missing", async () => {
    const fs = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const root = await fs.mkdtemp(path.join(tmpdir(), "sound-prune-safe-"));
    const userData = path.join(root, "userData");
    const coreData = path.join(root, "coreData");
    const soundsDir = path.join(userData, "notification-sounds");
    const soundId = "55555555-5555-4555-8555-555555555555.ogg";

    try {
      await fs.mkdir(soundsDir, { recursive: true });
      await fs.mkdir(coreData, { recursive: true });
      await fs.writeFile(path.join(soundsDir, soundId), "audio");

      // Missing preferences.json -> no-op.
      await pruneOrphanedNotificationSounds(userData, coreData);
      expect(await fs.readdir(soundsDir)).toEqual([soundId]);

      // Malformed JSON -> no-op.
      await fs.writeFile(path.join(coreData, "preferences.json"), "{not-valid-json");
      await pruneOrphanedNotificationSounds(userData, coreData);
      expect(await fs.readdir(soundsDir)).toEqual([soundId]);
    } finally {
      await fs.rm(root, { force: true, recursive: true });
    }
  });
});
