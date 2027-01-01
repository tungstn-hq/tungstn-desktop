import crypto, { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAccountDownloads,
  clearVerifiedMediaDownloadCache,
  downloadGeneration,
  getExistingMediaDownloadRecord,
  getMediaDownloadStatus,
  getVerifiedCachedMediaDownloadForDrag,
  getVerifiedFingerprintCacheSize,
  MAX_READ_MEDIA_DOWNLOAD_BYTES,
  MAX_VERIFIED_FINGERPRINTS,
  mediaDownloadContentType,
  mediaDownloadPreviewUrl,
  openVerifiedMediaDownload,
  readMediaDownload,
  recordCompletedMediaDownload,
  removeRetiredAccountDownloads,
  warmVerifiedMediaDownloadFingerprint,
} from "./media-download-registry";
import { fileHandleStreamBody } from "./media-protocol-utils";

const { getPath, openPath, showItemInFolder, showMessageBox } = vi.hoisted(() => ({
  getPath: vi.fn(),
  openPath: vi.fn(),
  showItemInFolder: vi.fn(),
  showMessageBox: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { getPath },
  dialog: { showMessageBox },
  shell: { openPath, showItemInFolder },
}));

let tempDir: string;

function sha256Hex(content: Buffer | string): string {
  return createHash("sha256").update(content).digest("hex");
}

function makeKey(clientId: string, label: string): string {
  return `${encodeURIComponent(clientId)}~sha256:${sha256Hex(label)}`;
}

beforeAll(async () => {
  tempDir = await mkdtemp(path.join(tmpdir(), "tungstn-dl-registry-"));
  getPath.mockReturnValue(tempDir);
});

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  getPath.mockReturnValue(tempDir);
  clearVerifiedMediaDownloadCache();
});

describe("media-download-registry hardening and verification cache", () => {
  it("hashes once on cold start and 0 times across 100 subsequent verified opens", async () => {
    const filePath = path.join(tempDir, "cached-video.mp4");
    const content = Buffer.from("0123456789abcdef".repeat(256));
    await writeFile(filePath, content);
    const mediaKey = makeKey("alice", "cached-video");

    const record = await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "cached-video.mp4",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });
    expect(record).not.toBeNull();
    expect(mediaDownloadPreviewUrl(record!)).toBe(
      `tungstn-media-download://local/${encodeURIComponent(mediaKey)}`,
    );

    const hashSpy = vi.spyOn(crypto, "createHash");

    // Cold-start hashes exactly once.
    const first = await openVerifiedMediaDownload(mediaKey);
    expect(first).not.toBeNull();
    await first!.handle.close();
    expect(hashSpy).toHaveBeenCalledTimes(1);

    // 100 subsequent Range-like opens hit verifiedFingerprints with 0 hashes.
    for (let i = 0; i < 100; i += 1) {
      const hit = await openVerifiedMediaDownload(mediaKey);
      expect(hit).not.toBeNull();
      await hit!.handle.close();
    }
    expect(hashSpy).toHaveBeenCalledTimes(1);
  });

  it("coalesces concurrent cold-start verifications to 1 hash pass and re-checks follower fd fingerprint", async () => {
    const filePath = path.join(tempDir, "concurrent-video.mp4");
    const content = Buffer.alloc(256 * 1024, 0x42);
    await writeFile(filePath, content);
    const mediaKey = makeKey("alice", "concurrent-video");

    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "concurrent-video.mp4",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });

    const hashSpy = vi.spyOn(crypto, "createHash");
    const results = await Promise.all(
      Array.from({ length: 8 }, () => openVerifiedMediaDownload(mediaKey)),
    );
    expect(results.every((entry) => entry !== null)).toBe(true);
    for (const entry of results) {
      await entry!.handle.close();
    }
    expect(hashSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects follower coalescing when follower fd has a different inode/content than leader", async () => {
    const filePath = path.join(tempDir, "swap-race.mp4");
    const evilPath = path.join(tempDir, "swap-race-evil.mp4");
    const goodContent = Buffer.from("good-content-1234567890");
    const badContent = Buffer.from("evil-content-1234567890");
    await writeFile(filePath, goodContent);
    await writeFile(evilPath, badContent);
    const mediaKey = makeKey("alice", "swap-race");

    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "swap-race.mp4",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(goodContent),
      size: goodContent.byteLength,
    });

    // Delay the leader's first read and simulate follower opening a swapped inode (same size, corrupt bytes).
    let releaseLeaderRead!: () => void;
    let leaderReadStarted!: () => void;
    const leaderReadReady = new Promise<void>((resolve) => {
      leaderReadStarted = resolve;
    });
    const origOpen = fs.promises.open.bind(fs.promises);
    let openCount = 0;
    const openSpy = vi.spyOn(fs.promises, "open").mockImplementation(async (targetPath, ...rest) => {
      openCount += 1;
      if (openCount === 2 && targetPath === filePath) {
        return origOpen(evilPath, ...rest);
      }
      const handle = await origOpen(targetPath, ...rest);
      if (openCount === 1) {
        const origRead = handle.read.bind(handle);
        let pausedOnce = false;
        handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
          if (!pausedOnce) {
            pausedOnce = true;
            leaderReadStarted();
            await new Promise<void>((resolve) => {
              releaseLeaderRead = resolve;
            });
          }
          return origRead(...readArgs);
        }) as typeof handle.read;
      }
      return handle;
    });

    const leaderPromise = openVerifiedMediaDownload(mediaKey);
    await leaderReadReady;

    const followerPromise = openVerifiedMediaDownload(mediaKey);
    await Promise.resolve();
    releaseLeaderRead();

    const [leader, follower] = await Promise.all([leaderPromise, followerPromise]);
    openSpy.mockRestore();

    // Leader verified its own good fd; follower saw a different inode and re-hashed its bad fd -> rejected!
    expect(leader).not.toBeNull();
    await leader!.handle.close();
    expect(follower).toBeNull();
  });

  it("bypasses verifiedFingerprints cache when stats.ino === 0n", async () => {
    const filePath = path.join(tempDir, "fat32-ino-zero.bin");
    const content = Buffer.from("fat32 content");
    await writeFile(filePath, content);
    const mediaKey = makeKey("alice", "fat32-ino-zero");

    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "fat32-ino-zero.bin",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });

    const origOpen = fs.promises.open.bind(fs.promises);
    const openSpy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await origOpen(...args);
      const origStat = handle.stat.bind(handle);
      handle.stat = (async (opts?: unknown) => {
        const st = await origStat(opts as { bigint: true });
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { ino: 0n });
      }) as typeof handle.stat;
      return handle;
    });

    const hashSpy = vi.spyOn(crypto, "createHash");
    const first = await openVerifiedMediaDownload(mediaKey);
    const second = await openVerifiedMediaDownload(mediaKey);
    openSpy.mockRestore();

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    await first!.handle.close();
    await second!.handle.close();
    expect(hashSpy).toHaveBeenCalledTimes(2);
    expect(getVerifiedFingerprintCacheSize()).toBe(0);
  });

  it("invalidates entry when file is modified externally", async () => {
    const filePath = path.join(tempDir, "tampered.bin");
    const content = Buffer.from("original bytes");
    await writeFile(filePath, content);
    const mediaKey = makeKey("alice", "tampered");

    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "tampered.bin",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });

    expect(await getExistingMediaDownloadRecord(mediaKey)).not.toBeNull();

    // Tamper with content (same length) after caching fingerprint.
    await writeFile(filePath, Buffer.from("modified bytes"));
    expect(await getExistingMediaDownloadRecord(mediaKey)).toBeNull();
    expect((await getMediaDownloadStatus(mediaKey)).downloaded).toBe(false);
  });

  it("enforces bounded 512-entry LRU capacity on verifiedFingerprints", async () => {
    const filePath = path.join(tempDir, "lru-shared.bin");
    const content = Buffer.from("lru fixture");
    await writeFile(filePath, content);
    const digest = sha256Hex(content);
    const gen = downloadGeneration("lru-user");

    for (let i = 0; i < MAX_VERIFIED_FINGERPRINTS + 10; i += 1) {
      const key = makeKey("lru-user", `entry-${i}`);
      await recordCompletedMediaDownload({
        clientId: "lru-user",
        filePath,
        filename: "lru-shared.bin",
        generation: gen,
        mediaKey: key,
        sha256: digest,
        size: content.byteLength,
      });
      const verified = await openVerifiedMediaDownload(key);
      expect(verified).not.toBeNull();
      await verified!.handle.close();
    }

    expect(getVerifiedFingerprintCacheSize()).toBe(MAX_VERIFIED_FINGERPRINTS);
    await clearAccountDownloads("lru-user");
    expect(getVerifiedFingerprintCacheSize()).toBe(0);
  });

  it("handles 0-byte files cleanly and closes fd on stream EOF, cancel, and error", async () => {
    const emptyPath = path.join(tempDir, "empty.bin");
    await writeFile(emptyPath, Buffer.alloc(0));
    const emptyKey = makeKey("alice", "empty-file");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: emptyPath,
      filename: "empty.bin",
      generation: downloadGeneration("alice"),
      mediaKey: emptyKey,
      sha256: sha256Hex(Buffer.alloc(0)),
      size: 0,
    });

    const verifiedEmpty = await openVerifiedMediaDownload(emptyKey);
    expect(verifiedEmpty).not.toBeNull();
    const closeSpyEmpty = vi.spyOn(verifiedEmpty!.handle, "close");
    const body = fileHandleStreamBody(verifiedEmpty!.handle, 0);
    expect(body).toBeInstanceOf(Uint8Array);
    expect((body as Uint8Array).byteLength).toBe(0);
    await vi.waitFor(() => expect(closeSpyEmpty).toHaveBeenCalledTimes(1));

    // Stream cancel closes fd.
    const bigPath = path.join(tempDir, "stream-cancel.bin");
    const bigContent = Buffer.alloc(256 * 1024, 0x33);
    await writeFile(bigPath, bigContent);
    const bigKey = makeKey("alice", "stream-cancel");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: bigPath,
      filename: "stream-cancel.bin",
      generation: downloadGeneration("alice"),
      mediaKey: bigKey,
      sha256: sha256Hex(bigContent),
      size: bigContent.byteLength,
    });

    const verifiedCancel = await openVerifiedMediaDownload(bigKey);
    expect(verifiedCancel).not.toBeNull();
    const closeSpyCancel = vi.spyOn(verifiedCancel!.handle, "close");
    const stream = fileHandleStreamBody(verifiedCancel!.handle, bigContent.byteLength) as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    await reader.cancel();
    expect(closeSpyCancel).toHaveBeenCalledTimes(1);

    // Stream read error closes fd.
    const verifiedErr = await openVerifiedMediaDownload(bigKey);
    expect(verifiedErr).not.toBeNull();
    const closeSpyErr = vi.spyOn(verifiedErr!.handle, "close");
    vi.spyOn(verifiedErr!.handle, "read").mockRejectedValueOnce(new Error("EIO"));
    const errStream = fileHandleStreamBody(verifiedErr!.handle, bigContent.byteLength) as ReadableStream<Uint8Array>;
    await expect(errStream.getReader().read()).rejects.toThrow("EIO");
    expect(closeSpyErr).toHaveBeenCalledTimes(1);
  });

  it("rejects symlinks, directories, and FIFOs via O_NOFOLLOW | O_NONBLOCK", async () => {
    const realFile = path.join(tempDir, "real-target.bin");
    const content = Buffer.from("target");
    await writeFile(realFile, content);

    // Symlink
    const linkPath = path.join(tempDir, "symlink-target.bin");
    await symlink(realFile, linkPath);
    const symKey = makeKey("alice", "symlink");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: linkPath,
      filename: "symlink-target.bin",
      generation: downloadGeneration("alice"),
      mediaKey: symKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });
    expect(await openVerifiedMediaDownload(symKey)).toBeNull();

    // Directory
    const dirPath = path.join(tempDir, "a-directory");
    await mkdir(dirPath, { recursive: true });
    const dirKey = makeKey("alice", "directory");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: dirPath,
      filename: "a-directory",
      generation: downloadGeneration("alice"),
      mediaKey: dirKey,
      sha256: sha256Hex(""),
      size: 0,
    });
    expect(await openVerifiedMediaDownload(dirKey)).toBeNull();

    // FIFO (Unix)
    if (process.platform !== "win32") {
      const fifoPath = path.join(tempDir, "named-pipe.fifo");
      await promisify(execFile)("mkfifo", [fifoPath]);
      const fifoKey = makeKey("alice", "fifo");
      await recordCompletedMediaDownload({
        clientId: "alice",
        filePath: fifoPath,
        filename: "named-pipe.fifo",
        generation: downloadGeneration("alice"),
        mediaKey: fifoKey,
        sha256: sha256Hex(""),
        size: 0,
      });
      expect(await openVerifiedMediaDownload(fifoKey)).toBeNull();
    }
  });

  it("maps .mov, .mpeg/.mpg, .svg/.svgz, and .mkv to safe MIME types", () => {
    expect(mediaDownloadContentType("clip.mov")).toBe("video/quicktime");
    expect(mediaDownloadContentType("movie.mpeg")).toBe("video/mpeg");
    expect(mediaDownloadContentType("movie.mpg")).toBe("video/mpeg");
    expect(mediaDownloadContentType("vector.svg")).toBe("application/octet-stream");
    expect(mediaDownloadContentType("vector.svgz")).toBe("application/octet-stream");
    expect(mediaDownloadContentType("container.mkv")).toBe("application/octet-stream");
  });

  it("reads verified downloaded files as exact-length binary Uint8Array without base64", async () => {
    const filePath = path.join(tempDir, "tracker-song.xm");
    const content = Buffer.from([0x45, 0x78, 0x74, 0x65, 0x6e, 0x64, 0x65, 0x64, 0x00, 0xff]);
    await writeFile(filePath, content);
    const mediaKey = makeKey("alice", "tracker-song");

    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "tracker-song.xm",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });

    const result = await readMediaDownload(mediaKey);
    expect(result.ok).toBe(true);
    expect(result.mimeType).toBe("application/octet-stream");
    expect(result.bytes).toBeInstanceOf(Uint8Array);
    expect(result.bytes!.byteOffset).toBe(0);
    expect(result.bytes!.byteLength).toBe(content.byteLength);
    expect(result.bytes!.buffer.byteLength).toBe(content.byteLength);
    expect(Buffer.from(result.bytes!)).toEqual(content);

    // 0-byte verified file also returns an empty Uint8Array cleanly.
    const emptyPath = path.join(tempDir, "empty-read.txt");
    await writeFile(emptyPath, Buffer.alloc(0));
    const emptyKey = makeKey("alice", "empty-read");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: emptyPath,
      filename: "empty-read.txt",
      generation: downloadGeneration("alice"),
      mediaKey: emptyKey,
      sha256: sha256Hex(Buffer.alloc(0)),
      size: 0,
    });
    const emptyResult = await readMediaDownload(emptyKey);
    expect(emptyResult.ok).toBe(true);
    expect(emptyResult.bytes).toBeInstanceOf(Uint8Array);
    expect(emptyResult.bytes!.byteLength).toBe(0);
  });

  it("rejects readMediaDownload > 16 MiB before allocating or reading and closes fd", async () => {
    expect(MAX_READ_MEDIA_DOWNLOAD_BYTES).toBe(16 * 1024 * 1024);
    const filePath = path.join(tempDir, "oversized-sim.bin");
    const content = Buffer.from("tiny-backing-file");
    await writeFile(filePath, content);
    const oversizedBytes = MAX_READ_MEDIA_DOWNLOAD_BYTES + 1;
    const mediaKey = makeKey("alice", "oversized-read");

    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "oversized-sim.bin",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(content),
      size: oversizedBytes,
    });

    const origOpen = fs.promises.open.bind(fs.promises);
    const closeSpy = vi.fn();
    const readSpy = vi.fn();
    const openSpy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await origOpen(...args);
      const origStat = handle.stat.bind(handle);
      const origClose = handle.close.bind(handle);
      const origRead = handle.read.bind(handle);
      handle.stat = (async (opts?: unknown) => {
        const st = await origStat(opts as { bigint: true });
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          size: BigInt(oversizedBytes),
        });
      }) as typeof handle.stat;
      handle.read = (async (...readArgs: Parameters<typeof handle.read>) => {
        readSpy();
        return origRead(...readArgs);
      }) as typeof handle.read;
      handle.close = (async () => {
        closeSpy();
        return origClose();
      }) as typeof handle.close;
      return handle;
    });

    const result = await readMediaDownload(mediaKey);
    openSpy.mockRestore();

    expect(result).toEqual({ ok: false, reason: "too_large" });
    expect(readSpy).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("bumps downloadGeneration and purges verifiedFingerprints in removeRetiredAccountDownloads", async () => {
    const filePath = path.join(tempDir, "retired-account.txt");
    const content = Buffer.from("secret");
    await writeFile(filePath, content);
    const clientId = "retiring-user";
    const mediaKey = makeKey(clientId, "retired-file");

    const beforeGen = downloadGeneration(clientId);
    await recordCompletedMediaDownload({
      clientId,
      filePath,
      filename: "retired-account.txt",
      generation: beforeGen,
      mediaKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });

    // Populate fingerprint cache.
    const opened = await openVerifiedMediaDownload(mediaKey);
    expect(opened).not.toBeNull();
    await opened!.handle.close();
    expect(getVerifiedFingerprintCacheSize()).toBeGreaterThan(0);

    const hash = createHash("sha256").update(clientId).digest("hex");
    await removeRetiredAccountDownloads(new Set([hash]));

    expect(downloadGeneration(clientId)).toBe(beforeGen + 1);
    expect(getVerifiedFingerprintCacheSize()).toBe(0);
    expect((await getMediaDownloadStatus(mediaKey)).downloaded).toBe(false);
  });

  it("synchronously returns verified cached downloads for drag and rejects uncached, tampered, symlinked, or missing files", async () => {
    const filePath = path.join(tempDir, "draggable.png");
    const content = Buffer.from("verified-drag-image-bytes");
    await writeFile(filePath, content);
    const mediaKey = makeKey("alice", "draggable-file");

    expect(getVerifiedCachedMediaDownloadForDrag("not-a-valid-key")).toBeNull();
    expect(getVerifiedCachedMediaDownloadForDrag(mediaKey)).toBeNull();

    const record = await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "draggable.png",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });
    expect(record).not.toBeNull();

    // Unverified/uncached record returns null without hashing or invalidating the registry entry.
    const hashSpy = vi.spyOn(crypto, "createHash");
    expect(getVerifiedCachedMediaDownloadForDrag(mediaKey)).toBeNull();
    expect(hashSpy).not.toHaveBeenCalled();

    // Once verified via openVerifiedMediaDownload, synchronous drag lookup succeeds with 0 hashes.
    const opened = await openVerifiedMediaDownload(mediaKey);
    expect(opened).not.toBeNull();
    await opened!.handle.close();
    hashSpy.mockClear();

    const hit = getVerifiedCachedMediaDownloadForDrag(mediaKey);
    expect(hit).toEqual(record);
    expect(hashSpy).not.toHaveBeenCalled();

    // External modification invalidates the entry and returns null.
    await writeFile(filePath, Buffer.from("tampered-drag-image-bytes"));
    expect(getVerifiedCachedMediaDownloadForDrag(mediaKey)).toBeNull();
    expect((await getMediaDownloadStatus(mediaKey)).downloaded).toBe(false);

    // Symlink replacement after warming fingerprint is rejected and invalidated.
    const realTarget = path.join(tempDir, "drag-real-target.png");
    const swapPath = path.join(tempDir, "drag-swap-target.png");
    await writeFile(realTarget, content);
    await writeFile(swapPath, content);
    const symKey = makeKey("alice", "draggable-symlink-swap");
    const symRecord = await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: swapPath,
      filename: "drag-swap-target.png",
      generation: downloadGeneration("alice"),
      mediaKey: symKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });
    const swapStats = await fs.promises.lstat(swapPath, { bigint: true });
    warmVerifiedMediaDownloadFingerprint(symKey, symRecord!, swapStats);
    expect(getVerifiedCachedMediaDownloadForDrag(symKey)).toEqual(symRecord);

    await rm(swapPath, { force: true });
    await symlink(realTarget, swapPath);
    expect(getVerifiedCachedMediaDownloadForDrag(symKey)).toBeNull();
    expect((await getMediaDownloadStatus(symKey)).downloaded).toBe(false);

    // Deleted file after warming fingerprint is rejected and invalidated.
    const deletedPath = path.join(tempDir, "drag-deleted.png");
    await writeFile(deletedPath, content);
    const delKey = makeKey("alice", "draggable-deleted");
    const delRecord = await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: deletedPath,
      filename: "drag-deleted.png",
      generation: downloadGeneration("alice"),
      mediaKey: delKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });
    const delStats = await fs.promises.lstat(deletedPath, { bigint: true });
    warmVerifiedMediaDownloadFingerprint(delKey, delRecord!, delStats);
    await rm(deletedPath, { force: true });
    expect(getVerifiedCachedMediaDownloadForDrag(delKey)).toBeNull();
    expect((await getMediaDownloadStatus(delKey)).downloaded).toBe(false);

    // Warm skips caching when ino === 0n (e.g. FAT32).
    const fatPath = path.join(tempDir, "drag-fat32.png");
    await writeFile(fatPath, content);
    const fatKey = makeKey("alice", "draggable-fat32");
    const fatRecord = await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: fatPath,
      filename: "drag-fat32.png",
      generation: downloadGeneration("alice"),
      mediaKey: fatKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });
    const realFatStats = await fs.promises.lstat(fatPath, { bigint: true });
    const zeroInoStats = Object.assign(
      Object.create(Object.getPrototypeOf(realFatStats)),
      realFatStats,
      { ino: 0n },
    ) as fs.BigIntStats;
    warmVerifiedMediaDownloadFingerprint(fatKey, fatRecord!, zeroInoStats);
    expect(getVerifiedCachedMediaDownloadForDrag(fatKey)).toBeNull();
  });

  it("lazily migrates verified legacyMediaKey to newKey (including verifiedFingerprints and disk registry) and rejects cross-account legacy keys", async () => {
    const filePath = path.join(tempDir, "legacy-migrated.mp4");
    const content = Buffer.from("legacy-verified-video-bytes");
    await writeFile(filePath, content);
    const legacyKey = makeKey("alice", "legacy-identity-v1");
    const newKey = makeKey("alice", "new-identity-v2");
    const bobNewKey = makeKey("bob", "bob-identity-v2");

    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "legacy-migrated.mp4",
      generation: downloadGeneration("alice"),
      mediaKey: legacyKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });

    // Cross-account lookup MUST fail closed and leave alice's legacy entry untouched.
    const crossAccount = await getMediaDownloadStatus(bobNewKey, legacyKey);
    expect(crossAccount.downloaded).toBe(false);
    expect(await getExistingMediaDownloadRecord(legacyKey)).not.toBeNull();

    // Same-account lookup lazily migrates legacyKey -> newKey (with 0 extra hashes after prior verification).
    const hashSpy = vi.spyOn(crypto, "createHash");
    const migrated = await getMediaDownloadStatus(newKey, legacyKey);
    expect(migrated).toMatchObject({
      downloaded: true,
      filename: "legacy-migrated.mp4",
      localUrl: `tungstn-media-download://local/${encodeURIComponent(newKey)}`,
      size: content.byteLength,
    });
    expect(hashSpy).not.toHaveBeenCalled();

    // Fingerprint cache was migrated so subsequent opens & drag lookups under newKey require 0 hashes.
    const openedNew = await openVerifiedMediaDownload(newKey);
    expect(openedNew).not.toBeNull();
    await openedNew!.handle.close();
    expect(getVerifiedCachedMediaDownloadForDrag(newKey)).toMatchObject({
      mediaKey: newKey,
      path: filePath,
    });
    expect(getVerifiedCachedMediaDownloadForDrag(legacyKey)).toBeNull();
    expect(hashSpy).not.toHaveBeenCalled();

    // Old legacyKey is removed and disk media-downloads.json now records newKey.
    expect((await getMediaDownloadStatus(legacyKey)).downloaded).toBe(false);
    const registryJson = JSON.parse(
      await fs.promises.readFile(path.join(tempDir, "account-storage", "media-downloads.json"), "utf8"),
    ) as Array<{ mediaKey: string }>;
    expect(registryJson.some((entry) => entry.mediaKey === newKey)).toBe(true);
    expect(registryJson.some((entry) => entry.mediaKey === legacyKey)).toBe(false);

    // Also migrates legacy fnv1a: keys cleanly.
    const fnvPath = path.join(tempDir, "legacy-fnv.bin");
    const fnvContent = Buffer.from("fnv1a-payload");
    await writeFile(fnvPath, fnvContent);
    const fnvLegacyKey = "alice~fnv1a:deadbeef";
    const fnvNewKey = makeKey("alice", "upgraded-from-fnv1a");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: fnvPath,
      filename: "legacy-fnv.bin",
      generation: downloadGeneration("alice"),
      mediaKey: fnvLegacyKey,
      sha256: sha256Hex(fnvContent),
      size: fnvContent.byteLength,
    });
    const fnvStatus = await getMediaDownloadStatus(fnvNewKey, fnvLegacyKey);
    expect(fnvStatus.downloaded).toBe(true);
    expect(fnvStatus.localUrl).toBe(
      `tungstn-media-download://local/${encodeURIComponent(fnvNewKey)}`,
    );
    expect((await getMediaDownloadStatus(fnvLegacyKey)).downloaded).toBe(false);

    // Tampered legacy file is invalidated and does not migrate to newKey.
    const tamperedPath = path.join(tempDir, "legacy-tampered.bin");
    await writeFile(tamperedPath, Buffer.from("good-bytes"));
    const tamperedLegacyKey = makeKey("alice", "legacy-tampered");
    const tamperedNewKey = makeKey("alice", "new-tampered");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: tamperedPath,
      filename: "legacy-tampered.bin",
      generation: downloadGeneration("alice"),
      mediaKey: tamperedLegacyKey,
      sha256: sha256Hex("good-bytes"),
      size: 10,
    });
    await writeFile(tamperedPath, Buffer.from("evil-bytes"));
    expect((await getMediaDownloadStatus(tamperedNewKey, tamperedLegacyKey)).downloaded).toBe(false);
    expect((await getMediaDownloadStatus(tamperedNewKey)).downloaded).toBe(false);
  });

  it("removes retired accounts from resumable-downloads.json while preserving other accounts", async () => {
    const storageDir = path.join(tempDir, "account-storage");
    await mkdir(storageDir, { recursive: true });
    const resumablePath = path.join(storageDir, "resumable-downloads.json");
    const aliceKey = makeKey("retired-resumable", "file-a");
    const bobKey = makeKey("active-resumable", "file-b");
    await writeFile(
      resumablePath,
      JSON.stringify({
        [sha256Hex(aliceKey)]: { clientId: "retired-resumable", filename: "a.bin", mediaKey: aliceKey },
        [sha256Hex(bobKey)]: { clientId: "active-resumable", filename: "b.bin", mediaKey: bobKey },
      }),
    );

    const retiredHash = createHash("sha256").update("retired-resumable").digest("hex");
    await removeRetiredAccountDownloads(new Set([retiredHash]));

    const remaining = JSON.parse(await fs.promises.readFile(resumablePath, "utf8")) as Record<string, unknown>;
    expect(remaining[sha256Hex(aliceKey)]).toBeUndefined();
    expect(remaining[sha256Hex(bobKey)]).toEqual({
      clientId: "active-resumable",
      filename: "b.bin",
      mediaKey: bobKey,
    });
  });
});
