import crypto, { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, NativeImage } from "electron";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAccountDownloads,
  clearResumableDownloadIndexCache,
  clearVerifiedMediaDownloadCache,
  downloadGeneration,
  getMediaDownloadStatus,
  hashDownloadAccountOwner,
  openVerifiedMediaDownload,
  recordCompletedMediaDownload,
  removeRetiredAccountDownloads,
} from "./media-download-registry";
import {
  FREE_DISK_RESERVE_BYTES,
  isInternalMediaDownloadEvent,
  MEDIA_DOWNLOAD_SCHEME,
  mediaDownloadResumeKey,
  MediaDownloadService,
} from "./media-downloads";
import {
  isRemoteImageError,
  MAX_CLIPBOARD_IMAGE_BYTES,
  REMOTE_IMAGE_ERROR_MESSAGES,
  RemoteImageError,
} from "./remote-image-contract";
import { APP_DOCUMENT_URL, APP_ORIGIN } from "./security";
import { SidecarService } from "./sidecar-service";

const mocks = vi.hoisted(() => {
  const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipcListeners = new Map<string, (...args: unknown[]) => unknown>();
  const protocolHandlers = new Map<string, (req: Request) => Promise<Response>>();
  class MockElectronClipboardItem {
    readonly items: Record<string, Blob | string>;
    constructor(items: Record<string, Blob | string>) {
      this.items = items;
    }
  }
  const createFromDataURL = vi.fn((dataUrl: string) => ({
    dataUrl,
    isEmpty: () => !dataUrl.startsWith("data:image/png;base64,"),
  }));
  return {
    ClipboardItem: MockElectronClipboardItem,
    clipboardWrite: vi.fn(),
    createFromDataURL,
    getPath: vi.fn(),
    ipcHandlers,
    ipcListeners,
    protocolHandlers,
    runRemoteImage: vi.fn(),
    showSaveDialog: vi.fn(),
    spawn: vi.fn(),
  };
});

vi.mock("child_process", () => ({
  spawn: mocks.spawn,
}));

vi.mock("./remote-image-service", () => ({
  runRemoteImage: mocks.runRemoteImage,
}));

vi.mock("electron", () => ({
  ClipboardItem: mocks.ClipboardItem,
  app: { getPath: mocks.getPath },
  clipboard: { write: mocks.clipboardWrite },
  dialog: { showMessageBox: vi.fn(), showSaveDialog: mocks.showSaveDialog },
  ipcMain: {
    handle: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
      mocks.ipcHandlers.set(channel, listener);
    }),
    on: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
      mocks.ipcListeners.set(channel, listener);
    }),
  },
  nativeImage: {
    createFromDataURL: mocks.createFromDataURL,
  },
  protocol: {
    handle: vi.fn((scheme: string, handler: (req: Request) => Promise<Response>) => {
      mocks.protocolHandlers.set(scheme, handler);
    }),
  },
  shell: { openPath: vi.fn(), showItemInFolder: vi.fn() },
}));

let rootDir: string;
let userDataDir: string;
let stagingDir: string;
let downloadsDir: string;

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function makeMediaKey(clientId: string, label: string): string {
  return `${encodeURIComponent(clientId)}~sha256:${sha256Hex(label)}`;
}

function makeMockWindow() {
  const send = vi.fn();
  const mainFrame = {
    detached: false,
    isDestroyed: () => false,
    url: APP_DOCUMENT_URL,
  };
  const win = {
    isDestroyed: () => false,
    webContents: {
      isCrashed: () => false,
      isDestroyed: () => false,
      mainFrame,
      send,
    },
  } as unknown as BrowserWindow;
  return { send, win };
}

function makeIpcEvent(): IpcMainInvokeEvent {
  return {
    sender: {
      on: vi.fn(),
      once: vi.fn(),
      removeListener: vi.fn(),
    },
  } as unknown as IpcMainInvokeEvent;
}

function makeDragEvent(options?: {
  destroyed?: boolean;
  startDrag?: ReturnType<typeof vi.fn>;
}): {
  event: IpcMainEvent;
  startDrag: ReturnType<typeof vi.fn>;
} {
  const startDrag = options?.startDrag ?? vi.fn();
  const event = {
    sender: {
      isDestroyed: vi.fn(() => options?.destroyed === true),
      startDrag,
    },
  } as unknown as IpcMainEvent;
  return { event, startDrag };
}

beforeAll(async () => {
  rootDir = await realpath(
    await mkdtemp(path.join(tmpdir(), "tungstn-media-downloads-")),
  );
  userDataDir = path.join(rootDir, "user-data");
  stagingDir = path.join(userDataDir, "download-staging");
  downloadsDir = path.join(rootDir, "downloads");
  await fs.promises.mkdir(stagingDir, { recursive: true });
  await fs.promises.mkdir(downloadsDir, { recursive: true });
  mocks.getPath.mockImplementation((name: string) => {
    if (name === "downloads") return downloadsDir;
    return userDataDir;
  });
});

afterAll(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

beforeEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  mocks.ipcHandlers.clear();
  mocks.ipcListeners.clear();
  mocks.protocolHandlers.clear();
  mocks.createFromDataURL.mockImplementation((dataUrl: string) => ({
    dataUrl,
    isEmpty: () => !dataUrl.startsWith("data:image/png;base64,"),
  }));
  clearVerifiedMediaDownloadCache();
  clearResumableDownloadIndexCache();
  mocks.getPath.mockImplementation((name: string) => {
    if (name === "downloads") return downloadsDir;
    return userDataDir;
  });
  // Clean staging & downloads dirs between tests.
  for (const dir of [stagingDir, downloadsDir]) {
    const entries = await fs.promises.readdir(dir).catch(() => []);
    for (const entry of entries) {
      await rm(path.join(dir, entry), { recursive: true, force: true });
    }
  }
});

describe("MediaDownloadService protocol handler", () => {
  it("hashes once on cold start, serves 100 Range seeks with 0 hashes, and enforces strict URL/method/HEAD/416/403 checks", async () => {
    const filePath = path.join(downloadsDir, "seekable.mp4");
    const content = Buffer.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".repeat(200));
    await writeFile(filePath, content);
    const mediaKey = makeMediaKey("alice", "seekable-video");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "seekable.mp4",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });

    let allowWrite = true;
    const { win } = makeMockWindow();
    const service = new MediaDownloadService({
      assertMayWrite: () => {
        if (!allowWrite) throw new Error("Account retirement in progress");
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
      policy: { isDev: false },
    });
    service.registerProtocol();
    const handler = mocks.protocolHandlers.get(MEDIA_DOWNLOAD_SCHEME)!;
    const headers = { Origin: APP_ORIGIN, "Sec-Fetch-Site": "cross-site" };
    const encodedKey = encodeURIComponent(mediaKey);
    const validUrl = `${MEDIA_DOWNLOAD_SCHEME}://local/${encodedKey}`;

    const hashSpy = vi.spyOn(crypto, "createHash");

    // Cold-start Range request hashes once AND serves exact requested slice using explicit start.
    const coldRange = await handler(
      new Request(validUrl, { headers: { ...headers, Range: "bytes=10-19" } }),
    );
    expect(coldRange.status).toBe(206);
    expect(coldRange.headers.get("Content-Range")).toBe(`bytes 10-19/${content.byteLength}`);
    expect(coldRange.headers.get("Content-Type")).toBe("video/mp4");
    expect(Buffer.from(await coldRange.arrayBuffer())).toEqual(content.subarray(10, 20));
    expect(hashSpy).toHaveBeenCalledTimes(1);

    // 100 Range seeks hash 0 additional times.
    for (let i = 0; i < 100; i += 1) {
      const start = i * 16;
      const end = start + 15;
      const res = await handler(
        new Request(validUrl, { headers: { ...headers, Range: `bytes=${start}-${end}` } }),
      );
      expect(res.status).toBe(206);
      expect(Buffer.from(await res.arrayBuffer())).toEqual(content.subarray(start, end + 1));
    }
    expect(hashSpy).toHaveBeenCalledTimes(1);

    // HEAD returns headers and null body.
    const headRes = await handler(
      new Request(validUrl, { headers, method: "HEAD" }),
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("Content-Length")).toBe(String(content.byteLength));
    expect(headRes.headers.get("Accept-Ranges")).toBe("bytes");
    expect(headRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(headRes.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    expect(headRes.headers.get("Cache-Control")).toBe("no-store");
    expect(headRes.body).toBeNull();

    // Invalid Range -> 416.
    const rangeErr = await handler(
      new Request(validUrl, { headers: { ...headers, Range: "bytes=999999-1000000" } }),
    );
    expect(rangeErr.status).toBe(416);
    expect(rangeErr.headers.get("Content-Range")).toBe(`bytes */${content.byteLength}`);

    // Malformed / invalid URLs -> 400.
    const badUrls = [
      `${MEDIA_DOWNLOAD_SCHEME}://wrong-host/${encodedKey}`,
      `${MEDIA_DOWNLOAD_SCHEME}://local:8080/${encodedKey}`,
      `${MEDIA_DOWNLOAD_SCHEME}://local/${encodedKey}?foo=bar`,
      `${MEDIA_DOWNLOAD_SCHEME}://local/${encodedKey}?`,
      `${MEDIA_DOWNLOAD_SCHEME}://local/${encodedKey}/extra-segment`,
      `${MEDIA_DOWNLOAD_SCHEME}://local/`,
      `${MEDIA_DOWNLOAD_SCHEME}://local/%E0%A4%A`,
      `${MEDIA_DOWNLOAD_SCHEME}://local/not-a-valid-key`,
    ];
    for (const badUrl of badUrls) {
      const res = await handler(new Request(badUrl, { headers }));
      expect(res.status, badUrl).toBe(400);
    }

    // Synthetic protocol requests carrying userinfo or syntactically malformed URLs -> 400.
    for (const syntheticUrl of [
      `${MEDIA_DOWNLOAD_SCHEME}://user:pass@local/${encodedKey}`,
      `${MEDIA_DOWNLOAD_SCHEME}://[::1`,
    ]) {
      const res = await handler({
        headers: new Headers(headers),
        method: "GET",
        url: syntheticUrl,
      } as unknown as Request);
      expect(res.status, syntheticUrl).toBe(400);
    }

    // Disallowed method -> 405.
    const postRes = await handler(new Request(validUrl, { headers, method: "POST" }));
    expect(postRes.status).toBe(405);

    // assertMayWrite denial -> 403 (NOT 500!).
    allowWrite = false;
    const deniedRes = await handler(new Request(validUrl, { headers }));
    expect(deniedRes.status).toBe(403);
  });
});

describe("MediaDownloadService streaming orchestration and safe publish", () => {
  it("validates start inputs, deduplicates activeByMediaKey, pre-registers before invoke, and handles non-Error rejections without logging sourceJson", async () => {
    const { send, win } = makeMockWindow();
    const invokeSidecar = vi.fn();
    const cancelSidecarDownload = vi.fn();
    const service = new MediaDownloadService({
      cancelSidecarDownload,
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar,
      isTrustedIpcSender: () => true,
      policy: { isDev: false },
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;
    const activeListHandler = mocks.ipcHandlers.get("media-download-active-list")!;
    const event = makeIpcEvent();

    // Rejects legacy fnv1a: key, clientId mismatch, >16 KiB sourceJson, non-mxc URL.
    await expect(startHandler(event, {
      clientId: "alice",
      filename: "a.bin",
      mediaKey: "alice~fnv1a:00000001",
      url: "mxc://example.org/a",
    })).rejects.toThrow("Invalid media download key");

    await expect(startHandler(event, {
      clientId: "alice",
      filename: "a.bin",
      mediaKey: makeMediaKey("bob", "mismatch"),
      url: "mxc://example.org/a",
    })).rejects.toThrow("does not match account");

    await expect(startHandler(event, {
      clientId: "alice",
      filename: "a.bin",
      mediaKey: makeMediaKey("alice", "huge-source"),
      sourceJson: "x".repeat(16 * 1024 + 1),
    })).rejects.toThrow("exceeds size limit");

    await expect(startHandler(event, {
      clientId: "alice",
      filename: "a.bin",
      mediaKey: makeMediaKey("alice", "http-url"),
      url: "https://evil.example/file",
    })).rejects.toThrow("Invalid media download source");

    // Non-Error string rejection from SidecarService.rejectPending does not log sourceJson and cleans up maps.
    const secretSourceJson = JSON.stringify({ file: { key: { k: "SUPER_SECRET_AES_KEY" }, url: "mxc://example.org/secret" } });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    invokeSidecar.mockRejectedValueOnce("Sidecar stopping");

    const failedStart = await startHandler(event, {
      clientId: "alice",
      filename: "secret.bin",
      mediaKey: makeMediaKey("alice", "string-reject"),
      sourceJson: secretSourceJson,
    });
    expect(failedStart).toMatchObject({ code: "sidecar_restarted", state: "failed" });
    expect(service.activeDownloads).toBe(0);
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain("SUPER_SECRET_AES_KEY");
    warnSpy.mockRestore();

    // Pre-registration before invoke: immediate MediaDownloadFinished arriving during invoke succeeds cleanly!
    const fastBytes = Buffer.from("instant download payload");
    const fastKey = makeMediaKey("alice", "instant-finish");
    invokeSidecar.mockImplementationOnce(async (_cmd, args: { downloadId: string; clientId: string }) => {
      const stagedName = `${args.downloadId}.verified`;
      await writeFile(path.join(stagingDir, stagedName), fastBytes);
      service.handleSidecarEvent({
        domain: "MediaDownloadFinished",
        payload: {
          clientId: args.clientId,
          downloadId: args.downloadId,
          outcome: {
            sha256: sha256Hex(fastBytes),
            size: fastBytes.byteLength,
            stagedFilename: stagedName,
            status: "completed",
          },
        },
      });
      return { downloadId: args.downloadId };
    });

    await startHandler(event, {
      clientId: "alice",
      filename: "instant.txt",
      mediaKey: fastKey,
      url: "mxc://example.org/instant",
    });
    await service.waitForPendingPublishes();
    expect(service.activeDownloads).toBe(0);
    expect((await getMediaDownloadStatus(fastKey)).downloaded).toBe(true);
    expect(await readFile(path.join(downloadsDir, "instant.txt"))).toEqual(fastBytes);

    // Dedup + clientId-scoped active-list.
    const dupKey = makeMediaKey("alice", "dedup-item");
    const bobKey = makeMediaKey("bob", "bob-item");
    invokeSidecar.mockResolvedValue({ ok: true });
    const first = await startHandler(event, {
      clientId: "alice",
      filename: "movie.mp4",
      mediaKey: dupKey,
      url: "mxc://example.org/movie",
    }) as { downloadId: string };
    const second = await startHandler(event, {
      clientId: "alice",
      filename: "movie.mp4",
      mediaKey: dupKey,
      url: "mxc://example.org/movie",
    }) as { downloadId: string };
    expect(second.downloadId).toBe(first.downloadId);
    expect(invokeSidecar).toHaveBeenCalledTimes(3); // 1 failed + 1 instant + 1 movie

    await startHandler(event, {
      clientId: "bob",
      filename: "bob.mp4",
      mediaKey: bobKey,
      url: "mxc://example.org/bob",
    });

    expect(service.activeDownloads).toBe(2);
    expect(activeListHandler(event, { clientId: "alice" })).toEqual([
      expect.objectContaining({ downloadId: first.downloadId, mediaKey: dupKey }),
    ]);
    expect(activeListHandler(event, { clientId: "bob" })).toEqual([
      expect.objectContaining({ mediaKey: bobKey }),
    ]);

    expect(send).toHaveBeenCalledWith(
      "media-download-finished",
      expect.objectContaining({ mediaKey: fastKey, state: "completed" }),
    );
  });

  it("publishes with collision suffix (1) on EEXIST without overwriting and closes staged handle before unlinking", async () => {
    const { win } = makeMockWindow();
    const callOrder: string[] = [];
    const origOpen = fs.promises.open.bind(fs.promises);
    const service = new MediaDownloadService({
      fsOps: {
        openReadOnly: async (filePath, platform) => {
          const handle = await origOpen(filePath, fs.constants.O_RDONLY);
          const stats = await handle.stat({ bigint: true });
          const origClose = handle.close.bind(handle);
          handle.close = async () => {
            callOrder.push(`close:${path.basename(filePath)}`);
            return origClose();
          };
          void platform;
          return { handle, stats };
        },
        unlink: async (filePath) => {
          callOrder.push(`unlink:${path.basename(filePath)}`);
          return fs.promises.unlink(filePath);
        },
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;

    // Pre-existing file at Downloads/report.pdf must NOT be overwritten.
    await writeFile(path.join(downloadsDir, "report.pdf"), "existing original");

    const mediaKey = makeMediaKey("alice", "collision-report");
    const started = await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "report.pdf",
      mediaKey,
      url: "mxc://example.org/report",
    }) as { downloadId: string };

    const newBytes = Buffer.from("newly downloaded pdf");
    const stagedFilename = `${started.downloadId}.verified`;
    await writeFile(path.join(stagingDir, stagedFilename), newBytes);

    service.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: started.downloadId,
        outcome: {
          sha256: sha256Hex(newBytes),
          size: newBytes.byteLength,
          stagedFilename,
          status: "completed",
        },
      },
    });
    await service.waitForPendingPublishes();

    expect(await readFile(path.join(downloadsDir, "report.pdf"), "utf8")).toBe("existing original");
    expect(await readFile(path.join(downloadsDir, "report (1).pdf"))).toEqual(newBytes);
    // Staged file was closed BEFORE being unlinked.
    expect(callOrder.indexOf(`close:${stagedFilename}`)).toBeGreaterThanOrEqual(0);
    expect(callOrder.indexOf(`unlink:${stagedFilename}`)).toBeGreaterThan(
      callOrder.indexOf(`close:${stagedFilename}`),
    );
    await expect(fs.promises.access(path.join(stagingDir, stagedFilename))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("handles EXDEV copy-once fallback for hardlink-capable FS, FAT32/exFAT direct-open FS, and low statfs reserve", async () => {
    const { send, win } = makeMockWindow();
    const makeExdev = () => Object.assign(new Error("EXDEV"), { code: "EXDEV" });
    const makeEopnotsupp = () => Object.assign(new Error("EOPNOTSUPP"), { code: "EOPNOTSUPP" });

    // 1. EXDEV on cross-device link, destination supports hardlinks (probe succeeds).
    const linkMock1 = vi.fn(async (src: string, dst: string) => {
      if (src.startsWith(stagingDir)) throw makeExdev();
      return fs.promises.link(src, dst);
    });
    const service1 = new MediaDownloadService({
      fsOps: {
        link: linkMock1,
        statfs: async () => ({ bavail: 10n * 1024n * 1024n, bsize: 4096n }),
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service1.registerIpc();
    const start1 = mocks.ipcHandlers.get("media-download-start")!;
    const bytes1 = Buffer.from("cross-device hardlink payload");
    const key1 = makeMediaKey("alice", "exdev-hardlink");
    const started1 = await start1(makeIpcEvent(), {
      clientId: "alice",
      filename: "exdev.bin",
      mediaKey: key1,
      url: "mxc://example.org/exdev1",
    }) as { downloadId: string };
    await writeFile(path.join(stagingDir, `${started1.downloadId}.verified`), bytes1);
    service1.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: started1.downloadId,
        outcome: {
          sha256: sha256Hex(bytes1),
          size: bytes1.byteLength,
          stagedFilename: `${started1.downloadId}.verified`,
          status: "completed",
        },
      },
    });
    await service1.waitForPendingPublishes();
    expect(await readFile(path.join(downloadsDir, "exdev.bin"))).toEqual(bytes1);
    expect(send).toHaveBeenCalledWith(
      "media-download-progress",
      expect.objectContaining({ mediaKey: key1, phase: "saving" }),
    );

    // 2. Non-hardlink destination (FAT32/exFAT: every link() throws EOPNOTSUPP) -> direct O_EXCL copy once!
    const linkMock2 = vi.fn(async () => {
      throw makeEopnotsupp();
    });
    const service2 = new MediaDownloadService({
      fsOps: {
        link: linkMock2,
        statfs: async () => ({ bavail: 10n * 1024n * 1024n, bsize: 4096n }),
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service2.registerIpc();
    const start2 = mocks.ipcHandlers.get("media-download-start")!;
    const bytes2 = Buffer.from("fat32 direct copy payload");
    const key2 = makeMediaKey("alice", "fat32-direct");
    const started2 = await start2(makeIpcEvent(), {
      clientId: "alice",
      filename: "exdev.bin", // collides with existing exdev.bin -> writes exdev (1).bin directly!
      mediaKey: key2,
      url: "mxc://example.org/exdev2",
    }) as { downloadId: string };
    await writeFile(path.join(stagingDir, `${started2.downloadId}.verified`), bytes2);
    service2.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: started2.downloadId,
        outcome: {
          sha256: sha256Hex(bytes2),
          size: bytes2.byteLength,
          stagedFilename: `${started2.downloadId}.verified`,
          status: "completed",
        },
      },
    });
    await service2.waitForPendingPublishes();
    expect(await readFile(path.join(downloadsDir, "exdev (1).bin"))).toEqual(bytes2);

    // 3. Low disk space on destination (< size + 1 GiB) fails cleanly with disk_full.
    send.mockClear();
    const service3 = new MediaDownloadService({
      fsOps: {
        statfs: async () => ({
          bavail: (FREE_DISK_RESERVE_BYTES / 4096n) - 1n,
          bsize: 4096n,
        }),
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
      platform: "win32", // Windows always uses copy path (avoids staging protected DACL)
    });
    service3.registerIpc();
    const start3 = mocks.ipcHandlers.get("media-download-start")!;
    const bytes3 = Buffer.from("win32 low disk");
    const key3 = makeMediaKey("alice", "low-disk");
    const started3 = await start3(makeIpcEvent(), {
      clientId: "alice",
      filename: "lowdisk.bin",
      mediaKey: key3,
      url: "mxc://example.org/lowdisk",
    }) as { downloadId: string };
    await writeFile(path.join(stagingDir, `${started3.downloadId}.verified`), bytes3);
    service3.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: started3.downloadId,
        outcome: {
          sha256: sha256Hex(bytes3),
          size: bytes3.byteLength,
          stagedFilename: `${started3.downloadId}.verified`,
          status: "completed",
        },
      },
    });
    await service3.waitForPendingPublishes();
    expect(send).toHaveBeenCalledWith(
      "media-download-finished",
      expect.objectContaining({ code: "disk_full", mediaKey: key3, state: "failed" }),
    );
  });

  it("reserves activeByMediaKey before Save As dialog, bypasses alreadyDownloaded, replaces confirmed file atomically, and rejects symlinks", async () => {
    const { send, win } = makeMockWindow();
    const invokeSidecar = vi.fn().mockResolvedValue({});
    const service = new MediaDownloadService({
      fsOps: {
        statfs: async () => ({ bavail: 10n * 1024n * 1024n, bsize: 4096n }),
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar,
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;

    // Existing recorded download would normally hit alreadyDownloaded, but saveAs: true bypasses it.
    const existingTarget = path.join(downloadsDir, "replace-me.txt");
    const oldBytes = Buffer.from("old file content");
    await writeFile(existingTarget, oldBytes);
    const mediaKey = makeMediaKey("alice", "save-as-replace");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: existingTarget,
      filename: "replace-me.txt",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(oldBytes),
      size: oldBytes.byteLength,
    });

    // Reserve activeByMediaKey BEFORE showSaveDialog resolves -> second click deduplicates!
    let resolveDialog!: (value: { canceled: boolean; filePath?: string }) => void;
    mocks.showSaveDialog.mockImplementationOnce(
      () => new Promise((resolve) => { resolveDialog = resolve; }),
    );
    const firstPromise = startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "replace-me.txt",
      mediaKey,
      saveAs: true,
      url: "mxc://example.org/replace",
    }) as Promise<{ downloadId: string }>;

    const dedupResult = await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "replace-me.txt",
      mediaKey,
      saveAs: true,
      url: "mxc://example.org/replace",
    }) as { downloadId: string };
    expect(mocks.showSaveDialog).toHaveBeenCalledTimes(1);

    resolveDialog({ canceled: false, filePath: existingTarget });
    const started = await firstPromise;
    expect(started.downloadId).toBe(dedupResult.downloadId);

    const replacementBytes = Buffer.from("fresh replaced content");
    await writeFile(path.join(stagingDir, `${started.downloadId}.verified`), replacementBytes);
    service.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: started.downloadId,
        outcome: {
          sha256: sha256Hex(replacementBytes),
          size: replacementBytes.byteLength,
          stagedFilename: `${started.downloadId}.verified`,
          status: "completed",
        },
      },
    });
    await service.waitForPendingPublishes();
    expect(await readFile(existingTarget)).toEqual(replacementBytes);

    // Rejects Save As target if target is a symlink.
    const symlinkTarget = path.join(downloadsDir, "symlink-dest.txt");
    await symlink(existingTarget, symlinkTarget);
    mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: symlinkTarget });
    send.mockClear();
    const symKey = makeMediaKey("alice", "save-as-symlink");
    const symStarted = await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "symlink-dest.txt",
      mediaKey: symKey,
      saveAs: true,
      url: "mxc://example.org/symlink-dest",
    }) as { downloadId: string };
    await writeFile(path.join(stagingDir, `${symStarted.downloadId}.verified`), replacementBytes);
    service.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: symStarted.downloadId,
        outcome: {
          sha256: sha256Hex(replacementBytes),
          size: replacementBytes.byteLength,
          stagedFilename: `${symStarted.downloadId}.verified`,
          status: "completed",
        },
      },
    });
    await service.waitForPendingPublishes();
    expect(send).toHaveBeenCalledWith(
      "media-download-finished",
      expect.objectContaining({ code: "publish_failed", mediaKey: symKey, state: "failed" }),
    );
  });

  it("handles forgetAccount, re-entrant cancelAllForShutdown, handleSidecarStopped, and SidecarService.cancelMediaDownload", async () => {
    const { send, win } = makeMockWindow();
    const cancelSidecarDownload = vi.fn();
    const service = new MediaDownloadService({
      cancelSidecarDownload,
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;
    const cancelHandler = mocks.ipcHandlers.get("media-download-cancel")!;

    const aliceKey = makeMediaKey("alice", "acct-forget-a");
    const bobKey = makeMediaKey("bob", "acct-forget-b");
    const aliceStart = await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "a.bin",
      mediaKey: aliceKey,
      url: "mxc://example.org/a",
    }) as { downloadId: string };
    const bobStart = await startHandler(makeIpcEvent(), {
      clientId: "bob",
      filename: "b.bin",
      mediaKey: bobKey,
      url: "mxc://example.org/b",
    }) as { downloadId: string };

    // Cross-account cancel attempt is refused.
    expect(cancelHandler(makeIpcEvent(), {
      clientId: "alice",
      downloadId: bobStart.downloadId,
    })).toEqual({ ok: false });

    // forgetAccount cancels only alice's jobs.
    await service.forgetAccount("alice");
    expect(cancelSidecarDownload).toHaveBeenCalledWith(aliceStart.downloadId);
    expect(service.activeDownloads).toBe(1);

    // handleSidecarStopped fails remaining active jobs with sidecar_restarted.
    send.mockClear();
    service.handleSidecarStopped();
    expect(service.activeDownloads).toBe(0);
    expect(send).toHaveBeenCalledWith(
      "media-download-finished",
      expect.objectContaining({
        code: "sidecar_restarted",
        downloadId: bobStart.downloadId,
        mediaKey: bobKey,
        state: "failed",
      }),
    );

    // cancelAllForShutdown does NOT send cancel_download (preserving Rust shutdown .part/.meta.json),
    // transitions sidecar-active jobs to failed/sidecar_restarted (not cancelled), and is re-entrant.
    send.mockClear();
    cancelSidecarDownload.mockClear();
    const resumeKey = makeMediaKey("bob", "resume-after-cancel");
    const beforeQuit = await startHandler(makeIpcEvent(), {
      clientId: "bob",
      filename: "q.bin",
      mediaKey: resumeKey,
      url: "mxc://example.org/q",
    }) as { downloadId: string };
    service.cancelAllForShutdown();
    expect(service.activeDownloads).toBe(0);
    expect(cancelSidecarDownload).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(
      "media-download-finished",
      expect.objectContaining({
        code: "sidecar_restarted",
        downloadId: beforeQuit.downloadId,
        mediaKey: resumeKey,
        state: "failed",
      }),
    );

    // Can start a fresh download after cancelAllForShutdown (re-entrant!).
    const afterResume = await startHandler(makeIpcEvent(), {
      clientId: "bob",
      filename: "q2.bin",
      mediaKey: makeMediaKey("bob", "after-resume"),
      url: "mxc://example.org/q2",
    }) as { downloadId: string };
    expect(afterResume.downloadId).toBeTruthy();
    expect(service.activeDownloads).toBe(1);
    service.cancelAllForShutdown();

    // SidecarService.cancelMediaDownload writes out-of-band cancel_download frame.
    const child = Object.assign(new EventEmitter(), {
      kill: vi.fn(() => true),
      stdin: new PassThrough(),
      stdout: new PassThrough(),
    });
    mocks.spawn.mockReturnValue(child);
    const sidecar = new SidecarService({
      getSidecarPath: () => "tungstn-node",
      getWatchPath: () => "tungstn-node",
      isDev: false,
      onCoreEvent: vi.fn(),
      onRestart: vi.fn(),
    });
    sidecar.start();
    sidecar.cancelMediaDownload("11111111-1111-4111-8111-111111111111");
    expect(JSON.parse(child.stdin.read().toString())).toEqual({
      cancel_download: "11111111-1111-4111-8111-111111111111",
    });
    const disposePromise = sidecar.dispose();
    child.emit("close", 0, null);
    await disposePromise;
  });

  it("intercepts MediaDownloadProgress and MediaDownloadFinished in main.ts handleCoreEvent before forwarding to renderer", async () => {
    expect(isInternalMediaDownloadEvent({ domain: "MediaDownloadProgress", payload: {} })).toBe(true);
    expect(isInternalMediaDownloadEvent({ domain: "MediaDownloadFinished", payload: {} })).toBe(true);
    expect(isInternalMediaDownloadEvent({ domain: "TimelineUpdate", payload: {} })).toBe(false);

    const mainSource = await readFile(path.resolve(__dirname, "main.ts"), "utf8");
    const fnStart = mainSource.indexOf("function handleCoreEvent(");
    const fnBody = mainSource.slice(fnStart, fnStart + 1800);
    const progressIdx = fnBody.indexOf('"MediaDownloadProgress"');
    const finishedIdx = fnBody.indexOf('"MediaDownloadFinished"');
    const interceptIdx = fnBody.indexOf("mediaDownloads.handleSidecarEvent");
    const returnIdx = fnBody.indexOf("return;", interceptIdx);
    const gateIdx = fnBody.indexOf("rendererCanReceiveAppCommands");
    const coreEventSendIdx = fnBody.indexOf('"core-event"');

    expect(progressIdx).toBeGreaterThan(0);
    expect(finishedIdx).toBeGreaterThan(0);
    expect(interceptIdx).toBeGreaterThan(progressIdx);
    expect(returnIdx).toBeGreaterThan(interceptIdx);
    expect(returnIdx).toBeLessThan(gateIdx);
    expect(gateIdx).toBeLessThan(coreEventSendIdx);
  });

  it("ignores clearAccountDownloads late completions and cleans up post-dialog retirement", async () => {
    const { win } = makeMockWindow();
    const invokeSidecar = vi.fn().mockResolvedValue({});
    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar,
      isTrustedIpcSender: () => true,
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;

    let resolveDialog!: (v: { canceled: boolean; filePath?: string }) => void;
    mocks.showSaveDialog.mockImplementationOnce(
      () => new Promise((resolve) => { resolveDialog = resolve; }),
    );
    const key = makeMediaKey("retiring-save-as", "file");
    const pending = startHandler(makeIpcEvent(), {
      clientId: "retiring-save-as",
      filename: "out.bin",
      mediaKey: key,
      saveAs: true,
      url: "mxc://example.org/out",
    });

    await clearAccountDownloads("retiring-save-as");
    resolveDialog({ canceled: false, filePath: path.join(downloadsDir, "out.bin") });
    const result = await pending;
    expect(result).toEqual({ state: "cancelled" });
    expect(invokeSidecar).not.toHaveBeenCalled();
    expect(service.activeDownloads).toBe(0);
  });

  it("cleans up partial destination and staged files when cancelled mid-copy on non-hardlink FS", async () => {
    const { send, win } = makeMockWindow();
    const makeEopnotsupp = () => Object.assign(new Error("EOPNOTSUPP"), { code: "EOPNOTSUPP" });
    let cancelTriggered = false;
    let cancelHandlerRef!: (...args: unknown[]) => unknown;
    let activeDownloadId = "";

    const service = new MediaDownloadService({
      fsOps: {
        link: async () => {
          throw makeEopnotsupp();
        },
        openExclusiveWrite: async (filePath) => {
          const handle = await fs.promises.open(
            filePath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
            0o600,
          );
          const origWrite = handle.write.bind(handle);
          handle.write = (async (...args: Parameters<typeof handle.write>) => {
            const res = await origWrite(...args);
            if (!cancelTriggered && !path.basename(filePath).startsWith(".tungstn-probe-")) {
              cancelTriggered = true;
              cancelHandlerRef(makeIpcEvent(), {
                clientId: "alice",
                downloadId: activeDownloadId,
              });
            }
            return res;
          }) as typeof handle.write;
          return handle;
        },
        statfs: async () => ({ bavail: 10n * 1024n * 1024n, bsize: 4096n }),
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;
    cancelHandlerRef = mocks.ipcHandlers.get("media-download-cancel")!;

    const bigBytes = Buffer.alloc(256 * 1024, 0x55);
    const key = makeMediaKey("alice", "cancel-mid-copy");
    const started = await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "cancelled-copy.bin",
      mediaKey: key,
      url: "mxc://example.org/cancel-mid-copy",
    }) as { downloadId: string };
    activeDownloadId = started.downloadId;

    const stagedName = `${started.downloadId}.verified`;
    await writeFile(path.join(stagingDir, stagedName), bigBytes);
    service.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: started.downloadId,
        outcome: {
          sha256: sha256Hex(bigBytes),
          size: bigBytes.byteLength,
          stagedFilename: stagedName,
          status: "completed",
        },
      },
    });
    await service.waitForPendingPublishes();

    expect(cancelTriggered).toBe(true);
    expect(service.activeDownloads).toBe(0);
    expect(send).toHaveBeenCalledWith(
      "media-download-finished",
      expect.objectContaining({ mediaKey: key, state: "cancelled" }),
    );
    // Neither partial destination nor staged file remains on disk.
    expect(await fs.promises.readdir(downloadsDir)).toEqual([]);
    expect(await fs.promises.readdir(stagingDir)).toEqual([]);
  });

  it("classifies synchronous Rust CommandError payloads accurately on start_media_download", async () => {
    const { send, win } = makeMockWindow();
    const invokeSidecar = vi.fn();
    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar,
      isTrustedIpcSender: () => true,
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;

    const cases = [
      {
        wireErr: { code: "TooManyConcurrentDownloads", kind: "Other", message: "Too many downloads in progress." },
        expectedCode: "too_many_concurrent_downloads",
      },
      {
        wireErr: { code: "MediaDownloadShuttingDown", kind: "Other", message: "Media downloads are shutting down" },
        expectedCode: "sidecar_restarted",
      },
      {
        wireErr: { code: null, kind: "ClientNotFound", message: "No authenticated client session" },
        expectedCode: "session_invalidated",
      },
      {
        wireErr: { code: null, kind: "InvalidArguments", message: "Invalid media source" },
        expectedCode: "invalid_source",
      },
    ] as const;

    for (const [idx, testCase] of cases.entries()) {
      send.mockClear();
      invokeSidecar.mockRejectedValueOnce(testCase.wireErr);
      const key = makeMediaKey("alice", `start-err-${idx}`);
      const res = await startHandler(makeIpcEvent(), {
        clientId: "alice",
        filename: "file.bin",
        mediaKey: key,
        url: `mxc://example.org/err-${idx}`,
      }) as { code?: string; state: string };

      expect(res.state).toBe("failed");
      expect(res.code).toBe(testCase.expectedCode);
      expect(send).toHaveBeenCalledWith(
        "media-download-finished",
        expect.objectContaining({ code: testCase.expectedCode, mediaKey: key, state: "failed" }),
      );
    }
  });

  it("returns failed sidecar_restarted when sidecar stops while start_media_download is pending", async () => {
    const { send, win } = makeMockWindow();
    let rejectStart!: (reason: unknown) => void;
    const invokeSidecar = vi.fn().mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectStart = reject; }),
    );
    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar,
      isTrustedIpcSender: () => true,
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;

    const key = makeMediaKey("alice", "crash-during-start");
    const pending = startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "crash.bin",
      mediaKey: key,
      url: "mxc://example.org/crash",
    });

    // Wait a tick for invokeSidecar to be called, then mimic SidecarService.stop():
    // rejectPending("Sidecar stopping") followed synchronously by onStopping -> handleSidecarStopped().
    await new Promise((resolve) => setTimeout(resolve, 0));
    rejectStart("Sidecar stopping");
    service.handleSidecarStopped();

    const result = await pending as { code?: string; state: string };
    expect(result.state).toBe("failed");
    expect(result.code).toBe("sidecar_restarted");
    expect(send).toHaveBeenCalledWith(
      "media-download-finished",
      expect.objectContaining({ code: "sidecar_restarted", mediaKey: key, state: "failed" }),
    );
  });

  it("unlinks staged file before emitting completed media-download-finished", async () => {
    const stagedSnapshotAtEmit: string[][] = [];
    const nlinkAtEmit: number[] = [];
    const { send, win } = makeMockWindow();
    send.mockImplementation((channel: string) => {
      if (channel === "media-download-finished") {
        stagedSnapshotAtEmit.push(fs.readdirSync(stagingDir));
        const published = path.join(downloadsDir, "clean-timing.bin");
        if (fs.existsSync(published)) {
          nlinkAtEmit.push(fs.statSync(published).nlink);
        }
      }
    });

    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;

    const bytes = Buffer.from("timing-verification-payload");
    const key = makeMediaKey("alice", "clean-timing");
    const started = await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "clean-timing.bin",
      mediaKey: key,
      url: "mxc://example.org/clean-timing",
    }) as { downloadId: string };

    const stagedName = `${started.downloadId}.verified`;
    await writeFile(path.join(stagingDir, stagedName), bytes);
    service.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: started.downloadId,
        outcome: {
          sha256: sha256Hex(bytes),
          size: bytes.byteLength,
          stagedFilename: stagedName,
          status: "completed",
        },
      },
    });
    await service.waitForPendingPublishes();

    expect(stagedSnapshotAtEmit).toEqual([[]]);
    expect(nlinkAtEmit).toEqual([1]);
  });
});

describe("MediaDownloadService direct clipboard image copy (media-download-copy-image)", () => {
  it("opens verified fd, runs isolated clipboard PNG conversion, writes ClipboardItem, and closes fd", async () => {
    const filePath = path.join(downloadsDir, "photo.webp");
    const sourceBytes = Buffer.from("RIFFxxxxWEBPraw-disk-image-bytes");
    const cleanPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42]);
    await writeFile(filePath, sourceBytes);
    const mediaKey = makeMediaKey("alice", "copy-direct-image");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "photo.webp",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(sourceBytes),
      size: sourceBytes.byteLength,
    });

    mocks.runRemoteImage.mockResolvedValue({ png: cleanPng, animatedFrameOnly: false });
    mocks.clipboardWrite.mockResolvedValue(undefined);

    const origOpen = fs.promises.open.bind(fs.promises);
    const closeSpy = vi.fn();
    const openSpy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await origOpen(...args);
      const origClose = handle.close.bind(handle);
      handle.close = (async () => {
        closeSpy();
        return origClose();
      }) as typeof handle.close;
      return handle;
    });

    const { win } = makeMockWindow();
    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const copyHandler = mocks.ipcHandlers.get("media-download-copy-image")!;

    const staticResult = await copyHandler(makeIpcEvent(), { clientId: "alice", mediaKey });
    expect(staticResult).toEqual({ animatedFrameOnly: false });

    mocks.runRemoteImage.mockResolvedValueOnce({ png: cleanPng, animatedFrameOnly: true });
    const animatedResult = await copyHandler(makeIpcEvent(), { clientId: "alice", mediaKey });
    expect(animatedResult).toEqual({ animatedFrameOnly: true });
    openSpy.mockRestore();

    expect(closeSpy).toHaveBeenCalled();
    expect(mocks.runRemoteImage).toHaveBeenCalledWith(
      { kind: "clipboard" },
      sourceBytes,
    );
    expect(mocks.clipboardWrite).toHaveBeenCalledTimes(2);
    const items = mocks.clipboardWrite.mock.calls[0]?.[0] as InstanceType<typeof mocks.ClipboardItem>[];
    expect(items).toHaveLength(1);
    const pngBlob = items[0]?.items["image/png"];
    expect(pngBlob).toBeInstanceOf(Blob);
    expect((pngBlob as Blob).type).toBe("image/png");
    expect(Array.from(new Uint8Array(await (pngBlob as Blob).arrayBuffer()))).toEqual(Array.from(cleanPng));
  });

  it("enforces trust, request validation, account binding, and assertMayWrite before touching disk or clipboard", async () => {
    const { win } = makeMockWindow();
    let trusted = true;
    let allowWrite = true;
    const service = new MediaDownloadService({
      assertMayWrite: () => {
        if (!allowWrite) throw new Error("Account retirement in progress");
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => trusted,
    });
    service.registerIpc();
    const copyHandler = mocks.ipcHandlers.get("media-download-copy-image")!;
    const validKey = makeMediaKey("alice", "validation-check");

    trusted = false;
    await expect(copyHandler(makeIpcEvent(), { clientId: "alice", mediaKey: validKey }))
      .rejects.toThrow("untrusted sender");
    trusted = true;

    await expect(copyHandler(makeIpcEvent(), null)).rejects.toThrow("Invalid media download copy request");
    await expect(copyHandler(makeIpcEvent(), { clientId: "", mediaKey: validKey }))
      .rejects.toThrow("Invalid client id");
    await expect(copyHandler(makeIpcEvent(), { clientId: "alice", mediaKey: "bad-key" }))
      .rejects.toThrow("Invalid media download key");
    await expect(copyHandler(makeIpcEvent(), { clientId: "bob", mediaKey: validKey }))
      .rejects.toThrow("does not match account");

    allowWrite = false;
    await expect(copyHandler(makeIpcEvent(), { clientId: "alice", mediaKey: validKey }))
      .rejects.toThrow("Account retirement in progress");

    expect(mocks.runRemoteImage).not.toHaveBeenCalled();
    expect(mocks.clipboardWrite).not.toHaveBeenCalled();
  });

  it("rejects missing, tampered, and symlink downloads with [missing]", async () => {
    const { win } = makeMockWindow();
    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const copyHandler = mocks.ipcHandlers.get("media-download-copy-image")!;

    await expect(
      copyHandler(makeIpcEvent(), { clientId: "alice", mediaKey: makeMediaKey("alice", "never-downloaded") }),
    ).rejects.toThrow("[missing]");

    // Symlink target must be rejected via O_NOFOLLOW.
    const realFile = path.join(downloadsDir, "real.png");
    const linkFile = path.join(downloadsDir, "link.png");
    const bytes = Buffer.from("png-bytes");
    await writeFile(realFile, bytes);
    await symlink(realFile, linkFile);
    const symKey = makeMediaKey("alice", "symlink-copy");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: linkFile,
      filename: "link.png",
      generation: downloadGeneration("alice"),
      mediaKey: symKey,
      sha256: sha256Hex(bytes),
      size: bytes.byteLength,
    });
    await expect(copyHandler(makeIpcEvent(), { clientId: "alice", mediaKey: symKey }))
      .rejects.toThrow("[missing]");

    // Externally tampered file must be rejected.
    const tamperedPath = path.join(downloadsDir, "tampered.png");
    await writeFile(tamperedPath, bytes);
    const tamperedKey = makeMediaKey("alice", "tampered-copy");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: tamperedPath,
      filename: "tampered.png",
      generation: downloadGeneration("alice"),
      mediaKey: tamperedKey,
      sha256: sha256Hex(bytes),
      size: bytes.byteLength,
    });
    await writeFile(tamperedPath, Buffer.from("evil-byte"));
    await expect(copyHandler(makeIpcEvent(), { clientId: "alice", mediaKey: tamperedKey }))
      .rejects.toThrow("[missing]");

    expect(mocks.runRemoteImage).not.toHaveBeenCalled();
    expect(mocks.clipboardWrite).not.toHaveBeenCalled();
  });

  it("rejects 0-byte and > 64 MiB downloads with [input_too_large] before reading bytes and closes fd", async () => {
    const { win } = makeMockWindow();
    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const copyHandler = mocks.ipcHandlers.get("media-download-copy-image")!;

    // 0-byte file
    const emptyPath = path.join(downloadsDir, "empty.png");
    await writeFile(emptyPath, Buffer.alloc(0));
    const emptyKey = makeMediaKey("alice", "empty-copy-image");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: emptyPath,
      filename: "empty.png",
      generation: downloadGeneration("alice"),
      mediaKey: emptyKey,
      sha256: sha256Hex(Buffer.alloc(0)),
      size: 0,
    });
    let emptyErr: unknown;
    try {
      await copyHandler(makeIpcEvent(), { clientId: "alice", mediaKey: emptyKey });
    } catch (error) {
      emptyErr = error;
    }
    expect(isRemoteImageError(emptyErr)).toBe(true);
    expect((emptyErr as RemoteImageError).code).toBe("input_too_large");
    expect((emptyErr as RemoteImageError).message).toBe(
      `[input_too_large] ${REMOTE_IMAGE_ERROR_MESSAGES.input_too_large}`,
    );

    // > 64 MiB file (verified in openVerifiedMediaDownload, then rejected before Buffer.alloc(oversizedSize)!)
    const oversizedBytes = MAX_CLIPBOARD_IMAGE_BYTES + 1;
    const hugePath = path.join(downloadsDir, "huge.png");
    const sparseHandle = await fs.promises.open(hugePath, "w");
    try {
      await sparseHandle.truncate(oversizedBytes);
    } finally {
      await sparseHandle.close();
    }
    const zeroSha = crypto.createHash("sha256");
    const chunk = Buffer.alloc(1024 * 1024);
    let remaining = oversizedBytes;
    while (remaining > 0) {
      const len = Math.min(chunk.length, remaining);
      zeroSha.update(chunk.subarray(0, len));
      remaining -= len;
    }
    const hugeKey = makeMediaKey("alice", "huge-copy-image");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: hugePath,
      filename: "huge.png",
      generation: downloadGeneration("alice"),
      mediaKey: hugeKey,
      sha256: zeroSha.digest("hex"),
      size: oversizedBytes,
    });

    const origOpen = fs.promises.open.bind(fs.promises);
    const closeSpy = vi.fn();
    const openSpy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await origOpen(...args);
      const origClose = handle.close.bind(handle);
      handle.close = (async () => {
        closeSpy();
        return origClose();
      }) as typeof handle.close;
      return handle;
    });
    const allocSpy = vi.spyOn(Buffer, "alloc");

    let hugeErr: unknown;
    try {
      await copyHandler(makeIpcEvent(), { clientId: "alice", mediaKey: hugeKey });
    } catch (error) {
      hugeErr = error;
    }
    openSpy.mockRestore();

    expect(isRemoteImageError(hugeErr)).toBe(true);
    expect((hugeErr as RemoteImageError).code).toBe("input_too_large");
    expect((hugeErr as RemoteImageError).message).toBe(
      `[input_too_large] ${REMOTE_IMAGE_ERROR_MESSAGES.input_too_large}`,
    );
    expect(allocSpy).not.toHaveBeenCalledWith(oversizedBytes);
    expect(closeSpy).toHaveBeenCalled();
    expect(mocks.runRemoteImage).not.toHaveBeenCalled();
    expect(mocks.clipboardWrite).not.toHaveBeenCalled();
  });

  it("propagates sanitized RemoteImageError codes and wraps unexpected worker errors", async () => {
    const filePath = path.join(downloadsDir, "dense.jpg");
    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]);
    await writeFile(filePath, bytes);
    const mediaKey = makeMediaKey("alice", "dense-jpeg");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "dense.jpg",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(bytes),
      size: bytes.byteLength,
    });

    const { win } = makeMockWindow();
    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const copyHandler = mocks.ipcHandlers.get("media-download-copy-image")!;

    mocks.runRemoteImage.mockRejectedValueOnce(
      new RemoteImageError("clipboard_png_too_large", "leaked /home/alice/secret.jpg"),
    );
    let pngTooLargeErr: unknown;
    try {
      await copyHandler(makeIpcEvent(), { clientId: "alice", mediaKey });
    } catch (error) {
      pngTooLargeErr = error;
    }
    expect(isRemoteImageError(pngTooLargeErr)).toBe(true);
    expect((pngTooLargeErr as RemoteImageError).code).toBe("clipboard_png_too_large");
    expect((pngTooLargeErr as RemoteImageError).message).toBe(
      `[clipboard_png_too_large] ${REMOTE_IMAGE_ERROR_MESSAGES.clipboard_png_too_large}`,
    );
    expect((pngTooLargeErr as RemoteImageError).message).not.toContain("secret.jpg");

    mocks.runRemoteImage.mockRejectedValueOnce(new Error("raw crash /tmp/private"));
    let workerErr: unknown;
    try {
      await copyHandler(makeIpcEvent(), { clientId: "alice", mediaKey });
    } catch (error) {
      workerErr = error;
    }
    expect(isRemoteImageError(workerErr)).toBe(true);
    expect((workerErr as RemoteImageError).code).toBe("worker_failed");
    expect((workerErr as RemoteImageError).message).toBe(
      `[worker_failed] ${REMOTE_IMAGE_ERROR_MESSAGES.worker_failed}`,
    );
    expect((workerErr as RemoteImageError).message).not.toContain("/tmp/private");
    expect(mocks.clipboardWrite).not.toHaveBeenCalled();
  });
});

describe("MediaDownloadService native file drag-out (media-download-start-drag)", () => {
  it("starts native drag for a verified cached file and caches the non-empty drag icon", async () => {
    const filePath = path.join(downloadsDir, "drag-verified.png");
    const content = Buffer.from("verified-drag-content");
    await writeFile(filePath, content);
    const mediaKey = makeMediaKey("alice", "drag-verified");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "drag-verified.png",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });
    const verified = await openVerifiedMediaDownload(mediaKey);
    expect(verified).not.toBeNull();
    await verified!.handle.close();

    const { win } = makeMockWindow();
    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const dragListener = mocks.ipcListeners.get("media-download-start-drag")!;
    expect(dragListener).toBeTypeOf("function");

    const drag1 = makeDragEvent();
    dragListener(drag1.event, { clientId: "alice", mediaKey });
    expect(drag1.startDrag).toHaveBeenCalledTimes(1);
    const dragArgs = drag1.startDrag.mock.calls[0]?.[0] as { file: string; icon: NativeImage };
    expect(dragArgs.file).toBe(filePath);
    expect(dragArgs.icon.isEmpty()).toBe(false);

    // Second drag reuses cached drag icon without recreating it.
    const drag2 = makeDragEvent();
    dragListener(drag2.event, { clientId: "alice", mediaKey });
    expect(drag2.startDrag).toHaveBeenCalledTimes(1);
    expect(mocks.createFromDataURL).toHaveBeenCalledTimes(1);
  });

  it("allows immediate native drag for freshly published downloads on both hardlink and EXDEV copy paths", async () => {
    const { win } = makeMockWindow();

    // 1. POSIX hardlink fast path
    const serviceHardlink = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    serviceHardlink.registerIpc();
    const startHardlink = mocks.ipcHandlers.get("media-download-start")!;
    const dragHardlink = mocks.ipcListeners.get("media-download-start-drag")!;

    const hardlinkBytes = Buffer.from("fresh-hardlink-drag-bytes");
    const hardlinkKey = makeMediaKey("alice", "fresh-hardlink-drag");
    const startedHardlink = await startHardlink(makeIpcEvent(), {
      clientId: "alice",
      filename: "fresh-hardlink.png",
      mediaKey: hardlinkKey,
      url: "mxc://example.org/fresh-hardlink",
    }) as { downloadId: string };
    await writeFile(path.join(stagingDir, `${startedHardlink.downloadId}.verified`), hardlinkBytes);
    serviceHardlink.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: startedHardlink.downloadId,
        outcome: {
          sha256: sha256Hex(hardlinkBytes),
          size: hardlinkBytes.byteLength,
          stagedFilename: `${startedHardlink.downloadId}.verified`,
          status: "completed",
        },
      },
    });
    await serviceHardlink.waitForPendingPublishes();

    const dragEvent1 = makeDragEvent();
    dragHardlink(dragEvent1.event, { clientId: "alice", mediaKey: hardlinkKey });
    expect(dragEvent1.startDrag).toHaveBeenCalledTimes(1);
    expect(dragEvent1.startDrag.mock.calls[0]?.[0]).toMatchObject({
      file: path.join(downloadsDir, "fresh-hardlink.png"),
    });

    // 2. EXDEV copy fallback path
    const serviceCopy = new MediaDownloadService({
      fsOps: {
        link: async (src, dst) => {
          if (src.startsWith(stagingDir)) {
            throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
          }
          return fs.promises.link(src, dst);
        },
        statfs: async () => ({ bavail: 10n * 1024n * 1024n, bsize: 4096n }),
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    serviceCopy.registerIpc();
    const startCopy = mocks.ipcHandlers.get("media-download-start")!;
    const dragCopy = mocks.ipcListeners.get("media-download-start-drag")!;

    const copyBytes = Buffer.from("fresh-copy-drag-bytes");
    const copyKey = makeMediaKey("alice", "fresh-copy-drag");
    const startedCopy = await startCopy(makeIpcEvent(), {
      clientId: "alice",
      filename: "fresh-copy.png",
      mediaKey: copyKey,
      url: "mxc://example.org/fresh-copy",
    }) as { downloadId: string };
    await writeFile(path.join(stagingDir, `${startedCopy.downloadId}.verified`), copyBytes);
    serviceCopy.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: startedCopy.downloadId,
        outcome: {
          sha256: sha256Hex(copyBytes),
          size: copyBytes.byteLength,
          stagedFilename: `${startedCopy.downloadId}.verified`,
          status: "completed",
        },
      },
    });
    await serviceCopy.waitForPendingPublishes();

    const dragEvent2 = makeDragEvent();
    dragCopy(dragEvent2.event, { clientId: "alice", mediaKey: copyKey });
    expect(dragEvent2.startDrag).toHaveBeenCalledTimes(1);
    expect(dragEvent2.startDrag.mock.calls[0]?.[0]).toMatchObject({
      file: path.join(downloadsDir, "fresh-copy.png"),
    });
  });

  it("silently rejects untrusted sender, invalid payloads, cross-account mismatch, assertMayWrite denial, unverified/uncached record, external modification, symlink swap, destroyed sender, and startDrag exceptions", async () => {
    const filePath = path.join(downloadsDir, "guarded-drag.png");
    const content = Buffer.from("guarded-drag-payload");
    await writeFile(filePath, content);
    const mediaKey = makeMediaKey("alice", "guarded-drag");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "guarded-drag.png",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });

    let trusted = true;
    let allowWrite = true;
    const { win } = makeMockWindow();
    const service = new MediaDownloadService({
      assertMayWrite: () => {
        if (!allowWrite) throw new Error("Account retirement in progress");
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => trusted,
      platform: "linux",
    });
    service.registerIpc();
    const dragListener = mocks.ipcListeners.get("media-download-start-drag")!;

    // Unverified/uncached record (not yet verified into verifiedFingerprints) is ignored.
    const uncachedDrag = makeDragEvent();
    expect(() => dragListener(uncachedDrag.event, { clientId: "alice", mediaKey })).not.toThrow();
    expect(uncachedDrag.startDrag).not.toHaveBeenCalled();

    // Verify into cache now.
    const opened = await openVerifiedMediaDownload(mediaKey);
    expect(opened).not.toBeNull();
    await opened!.handle.close();

    // Untrusted sender -> ignored silently.
    trusted = false;
    const untrustedDrag = makeDragEvent();
    expect(() => dragListener(untrustedDrag.event, { clientId: "alice", mediaKey })).not.toThrow();
    expect(untrustedDrag.startDrag).not.toHaveBeenCalled();
    trusted = true;

    // Invalid payloads & cross-account mismatch -> ignored silently.
    for (const invalidReq of [
      null,
      undefined,
      "string",
      [],
      { clientId: "", mediaKey },
      { clientId: "x".repeat(513), mediaKey },
      { clientId: "alice", mediaKey: "bad-key" },
      { clientId: "bob", mediaKey },
    ]) {
      const invalidDrag = makeDragEvent();
      expect(() => dragListener(invalidDrag.event, invalidReq)).not.toThrow();
      expect(invalidDrag.startDrag).not.toHaveBeenCalled();
    }

    // assertMayWrite denial -> ignored silently.
    allowWrite = false;
    const deniedDrag = makeDragEvent();
    expect(() => dragListener(deniedDrag.event, { clientId: "alice", mediaKey })).not.toThrow();
    expect(deniedDrag.startDrag).not.toHaveBeenCalled();
    allowWrite = true;

    // Destroyed sender -> ignored silently.
    const destroyedDrag = makeDragEvent({ destroyed: true });
    expect(() => dragListener(destroyedDrag.event, { clientId: "alice", mediaKey })).not.toThrow();
    expect(destroyedDrag.startDrag).not.toHaveBeenCalled();

    // startDrag throwing synchronously -> swallowed cleanly.
    const throwingDrag = makeDragEvent({
      startDrag: vi.fn(() => {
        throw new Error("OS drag failed");
      }),
    });
    expect(() => dragListener(throwingDrag.event, { clientId: "alice", mediaKey })).not.toThrow();
    expect(throwingDrag.startDrag).toHaveBeenCalledTimes(1);

    // Externally modified file -> rejected and invalidated.
    await writeFile(filePath, Buffer.from("evil-modified-length!"));
    const modifiedDrag = makeDragEvent();
    expect(() => dragListener(modifiedDrag.event, { clientId: "alice", mediaKey })).not.toThrow();
    expect(modifiedDrag.startDrag).not.toHaveBeenCalled();
    expect((await getMediaDownloadStatus(mediaKey)).downloaded).toBe(false);

    // Symlink replacement -> rejected and invalidated.
    const realFile = path.join(downloadsDir, "drag-real-source.png");
    const targetFile = path.join(downloadsDir, "drag-symlink-swap.png");
    await writeFile(realFile, content);
    await writeFile(targetFile, content);
    const symKey = makeMediaKey("alice", "drag-symlink-swap");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: targetFile,
      filename: "drag-symlink-swap.png",
      generation: downloadGeneration("alice"),
      mediaKey: symKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });
    const symVerified = await openVerifiedMediaDownload(symKey);
    expect(symVerified).not.toBeNull();
    await symVerified!.handle.close();

    await rm(targetFile, { force: true });
    await symlink(realFile, targetFile);
    const symDrag = makeDragEvent();
    expect(() => dragListener(symDrag.event, { clientId: "alice", mediaKey: symKey })).not.toThrow();
    expect(symDrag.startDrag).not.toHaveBeenCalled();
    expect((await getMediaDownloadStatus(symKey)).downloaded).toBe(false);
  });
});

describe("MediaDownloadService resumable downloads and legacy status IPC", () => {
  it("passes deterministic resumeKey & discardPartial, stores non-secret 0o600 index, forwards resumable failures, and prunes on cancel/complete", async () => {
    const resumablePath = path.join(userDataDir, "account-storage", "resumable-downloads.json");
    await rm(resumablePath, { force: true });

    const { send, win } = makeMockWindow();
    const invokeSidecar = vi.fn().mockResolvedValue({});
    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar,
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;

    const mediaKey = makeMediaKey("alice", "resumable-video-1");
    const expectedResumeKey = mediaDownloadResumeKey(mediaKey);
    expect(expectedResumeKey).toMatch(/^[a-f0-9]{64}$/);
    expect(expectedResumeKey).toBe(sha256Hex(mediaKey));

    const secretSourceJson = JSON.stringify({
      file: { key: { k: "SECRET_RESUME_KEY" }, url: "mxc://example.org/big-video" },
    });
    const customSavePath = path.join(downloadsDir, "custom-folder-name.mp4");
    mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: customSavePath });

    const started = await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "video.mp4",
      mediaKey,
      saveAs: true,
      sourceJson: secretSourceJson,
    }) as { downloadId: string };

    expect(invokeSidecar).toHaveBeenCalledWith("start_media_download", {
      clientId: "alice",
      discardPartial: false,
      downloadId: started.downloadId,
      resumeKey: expectedResumeKey,
      sourceJson: secretSourceJson,
    });

    // Verify resumable-downloads.json has mode 0o600 and NEVER stores sourceJson, keys, or full saveAs paths!
    const rawIndex = await readFile(resumablePath, "utf8");
    expect(rawIndex).not.toContain("SECRET_RESUME_KEY");
    expect(rawIndex).not.toContain(downloadsDir);
    expect(JSON.parse(rawIndex)[expectedResumeKey]).toEqual({
      clientId: "alice",
      filename: "custom-folder-name.mp4",
      mediaKey,
    });
    if (process.platform !== "win32") {
      const mode = (await fs.promises.stat(resumablePath)).mode & 0o777;
      expect(mode).toBe(0o600);
    }

    // Recoverable failure keeps index entry and forwards resumable/bytesReceived/totalBytes.
    service.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: started.downloadId,
        outcome: {
          bytesReceived: 4_194_304,
          code: "network",
          message: "Connection reset",
          resumable: true,
          status: "failed",
          totalBytes: 20_971_520,
        },
      },
    });
    await service.waitForPendingPublishes();

    expect(send).toHaveBeenCalledWith(
      "media-download-finished",
      expect.objectContaining({
        bytesReceived: 4_194_304,
        code: "network",
        downloadId: started.downloadId,
        mediaKey,
        resumable: true,
        state: "failed",
        totalBytes: 20_971_520,
      }),
    );
    expect(JSON.parse(await readFile(resumablePath, "utf8"))[expectedResumeKey]).toBeDefined();

    // Restart with discardPartial: true passes discardPartial: true; non-resumable failure removes index entry.
    const startedDiscard = await startHandler(makeIpcEvent(), {
      clientId: "alice",
      discardPartial: true,
      filename: "video.mp4",
      mediaKey,
      url: "mxc://example.org/big-video",
    }) as { downloadId: string };
    expect(invokeSidecar).toHaveBeenLastCalledWith("start_media_download", {
      clientId: "alice",
      discardPartial: true,
      downloadId: startedDiscard.downloadId,
      resumeKey: expectedResumeKey,
      sourceJson: JSON.stringify("mxc://example.org/big-video"),
    });

    service.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: startedDiscard.downloadId,
        outcome: {
          code: "not_found",
          resumable: false,
          status: "failed",
        },
      },
    });
    await service.waitForPendingPublishes();
    expect(JSON.parse(await readFile(resumablePath, "utf8"))[expectedResumeKey]).toBeUndefined();

    // forceRedownload: true implies discardPartial: true; completion removes index entry.
    const startedForce = await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "video.mp4",
      forceRedownload: true,
      mediaKey,
      url: "mxc://example.org/big-video",
    }) as { downloadId: string };
    expect(invokeSidecar).toHaveBeenLastCalledWith("start_media_download", {
      clientId: "alice",
      discardPartial: true,
      downloadId: startedForce.downloadId,
      resumeKey: expectedResumeKey,
      sourceJson: JSON.stringify("mxc://example.org/big-video"),
    });
    const doneBytes = Buffer.from("completed-video-bytes");
    await writeFile(path.join(stagingDir, `${startedForce.downloadId}.verified`), doneBytes);
    service.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: startedForce.downloadId,
        outcome: {
          sha256: sha256Hex(doneBytes),
          size: doneBytes.byteLength,
          stagedFilename: `${startedForce.downloadId}.verified`,
          status: "completed",
        },
      },
    });
    await service.waitForPendingPublishes();
    expect(JSON.parse(await readFile(resumablePath, "utf8"))[expectedResumeKey]).toBeUndefined();

    // Cancellation also removes index entry.
    const cancelKey = makeMediaKey("alice", "resumable-cancel");
    const startedCancel = await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "cancel.bin",
      mediaKey: cancelKey,
      url: "mxc://example.org/cancel",
    }) as { downloadId: string };
    service.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: startedCancel.downloadId,
        outcome: { status: "cancelled" },
      },
    });
    await service.waitForPendingPublishes();
    expect(JSON.parse(await readFile(resumablePath, "utf8"))[mediaDownloadResumeKey(cancelKey)]).toBeUndefined();

    // pruneAbandonedWrites cleans abandoned resumable-downloads.json.<uuid> temp files.
    const abandonedTmp = path.join(
      userDataDir,
      "account-storage",
      "resumable-downloads.json.11111111-1111-4111-8111-111111111111",
    );
    await writeFile(abandonedTmp, "partial-tmp");
    await service.pruneAbandonedWrites();
    await expect(fs.promises.access(abandonedTmp)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("hydrates media-download-resumable-list across restart, prunes stale entries, discards partials, and purges on forgetAccount", async () => {
    const resumablePath = path.join(userDataDir, "account-storage", "resumable-downloads.json");
    await rm(resumablePath, { force: true });

    const { win } = makeMockWindow();
    const aliceLiveKey = makeMediaKey("alice", "partial-live");
    const aliceStaleKey = makeMediaKey("alice", "partial-stale");
    const bobLiveKey = makeMediaKey("bob", "partial-bob");
    const aliceLiveResume = mediaDownloadResumeKey(aliceLiveKey);
    const aliceStaleResume = mediaDownloadResumeKey(aliceStaleKey);
    const bobLiveResume = mediaDownloadResumeKey(bobLiveKey);

    await fs.promises.mkdir(path.dirname(resumablePath), { recursive: true });
    await writeFile(
      resumablePath,
      JSON.stringify({
        [aliceLiveResume]: { clientId: "alice", filename: "live.mp4", mediaKey: aliceLiveKey },
        [aliceStaleResume]: { clientId: "alice", filename: "stale.mp4", mediaKey: aliceStaleKey },
        [bobLiveResume]: { clientId: "bob", filename: "bob.mp4", mediaKey: bobLiveKey },
      }),
    );

    let trusted = true;
    let allowWrite = true;
    const invokeSidecar = vi.fn(async (command: string, args: unknown) => {
      if (command === "list_resumable_media_downloads") {
        const { clientId } = args as { clientId: string };
        if (clientId === "alice") {
          return [
            {
              bytesReceived: 2_097_152,
              resumeKey: aliceLiveResume,
              totalBytes: 10_485_760,
              updatedAtMs: 1_700_000_000_100,
            },
            {
              bytesReceived: 100,
              resumeKey: "f".repeat(64), // unknown to index -> ignored cleanly
              totalBytes: null,
              updatedAtMs: 1_700_000_000_000,
            },
          ];
        }
        return [
          {
            bytesReceived: 512,
            resumeKey: bobLiveResume,
            totalBytes: 4096,
            updatedAtMs: 1_700_000_000_200,
          },
        ];
      }
      if (command === "discard_resumable_media_download") {
        return { removed: true };
      }
      if (command === "purge_account_download_partials") {
        return { removedCount: 1 };
      }
      return {};
    });

    // Fresh service instance simulates app restart loading resumable-downloads.json from disk.
    clearResumableDownloadIndexCache();
    const service = new MediaDownloadService({
      assertMayWrite: () => {
        if (!allowWrite) throw new Error("Account retirement in progress");
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar,
      isTrustedIpcSender: () => trusted,
    });
    service.registerIpc();
    const listHandler = mocks.ipcHandlers.get("media-download-resumable-list")!;
    const discardHandler = mocks.ipcHandlers.get("media-download-discard")!;

    // Trust and write-guard checks on list and discard.
    trusted = false;
    await expect(listHandler(makeIpcEvent(), { clientId: "alice" })).rejects.toThrow("untrusted sender");
    await expect(discardHandler(makeIpcEvent(), { clientId: "alice", mediaKey: aliceLiveKey })).rejects.toThrow(
      "untrusted sender",
    );
    trusted = true;

    allowWrite = false;
    await expect(listHandler(makeIpcEvent(), { clientId: "alice" })).rejects.toThrow("Account retirement in progress");
    await expect(discardHandler(makeIpcEvent(), { clientId: "alice", mediaKey: aliceLiveKey })).rejects.toThrow(
      "Account retirement in progress",
    );
    allowWrite = true;

    // Cross-account and malformed discard validation.
    await expect(discardHandler(makeIpcEvent(), { clientId: "alice", mediaKey: "bad-key" })).rejects.toThrow(
      "Invalid media download key",
    );
    await expect(discardHandler(makeIpcEvent(), { clientId: "alice", mediaKey: bobLiveKey })).rejects.toThrow(
      "does not match account",
    );

    // Listing alice joins with index, discards alice's stale entry, and preserves bob's entry!
    const listed = await listHandler(makeIpcEvent(), { clientId: "alice" });
    expect(listed).toEqual([
      {
        bytesReceived: 2_097_152,
        filename: "live.mp4",
        mediaKey: aliceLiveKey,
        totalBytes: 10_485_760,
        updatedAtMs: 1_700_000_000_100,
      },
    ]);
    const afterListDisk = JSON.parse(await readFile(resumablePath, "utf8")) as Record<string, unknown>;
    expect(afterListDisk[aliceLiveResume]).toBeDefined();
    expect(afterListDisk[aliceStaleResume]).toBeUndefined();
    expect(afterListDisk[bobLiveResume]).toBeDefined();

    // Discard removes entry from index and invokes discard_resumable_media_download.
    const discardRes = await discardHandler(makeIpcEvent(), { clientId: "alice", mediaKey: aliceLiveKey });
    expect(discardRes).toEqual({ ok: true });
    expect(invokeSidecar).toHaveBeenCalledWith("discard_resumable_media_download", {
      clientId: "alice",
      resumeKey: aliceLiveResume,
    });
    expect(JSON.parse(await readFile(resumablePath, "utf8"))[aliceLiveResume]).toBeUndefined();

    // forgetAccount removes bob's resumable entries AND invokes purge_account_download_partials (tolerant to rejection).
    invokeSidecar.mockRejectedValueOnce(new Error("sidecar restarting"));
    await expect(service.forgetAccount("bob")).resolves.toBeUndefined();
    expect(invokeSidecar).toHaveBeenCalledWith("purge_account_download_partials", { clientId: "bob" });
    expect(JSON.parse(await readFile(resumablePath, "utf8"))[bobLiveResume]).toBeUndefined();
  });

  it("supports optional legacyMediaKey on media-download-status IPC while rejecting invalid or cross-account legacy keys", async () => {
    const filePath = path.join(downloadsDir, "status-legacy.bin");
    const content = Buffer.from("legacy-ipc-payload");
    await writeFile(filePath, content);
    const legacyKey = makeMediaKey("alice", "ipc-legacy-old");
    const newKey = makeMediaKey("alice", "ipc-legacy-new");
    const bobKey = makeMediaKey("bob", "ipc-bob-legacy");

    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "status-legacy.bin",
      generation: downloadGeneration("alice"),
      mediaKey: legacyKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });

    const { win } = makeMockWindow();
    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
    });
    service.registerIpc();
    const statusHandler = mocks.ipcHandlers.get("media-download-status")!;

    // Rejects invalid and cross-account legacyMediaKey.
    await expect(statusHandler(makeIpcEvent(), newKey, "not-a-valid-key")).rejects.toThrow(
      "Invalid legacy media download key",
    );
    await expect(statusHandler(makeIpcEvent(), newKey, bobKey)).rejects.toThrow(
      "does not match account",
    );

    // 1-arg call remains backwards-compatible.
    expect(await statusHandler(makeIpcEvent(), newKey)).toMatchObject({ downloaded: false });

    // 2-arg call lazily migrates legacyKey -> newKey.
    const migrated = await statusHandler(makeIpcEvent(), newKey, legacyKey);
    expect(migrated).toMatchObject({
      downloaded: true,
      filename: "status-legacy.bin",
      localUrl: `tungstn-media-download://local/${encodeURIComponent(newKey)}`,
      size: content.byteLength,
    });
    expect(await statusHandler(makeIpcEvent(), newKey, null)).toMatchObject({ downloaded: true });
    expect(await statusHandler(makeIpcEvent(), legacyKey)).toMatchObject({ downloaded: false });
  });
});

describe("MediaDownloadService direct clipboard file copy (media-download-copy-file)", () => {
  it("verifies file on disk, closes fd, writes OS-native file clipboard entries, and returns { ok: true } without leaking path", async () => {
    const filePath = path.join(downloadsDir, "quarterly report #1.pdf");
    const content = Buffer.from("%PDF-1.7 verified-file-copy-content");
    await writeFile(filePath, content);
    const mediaKey = makeMediaKey("alice", "copy-file-happy");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "quarterly report #1.pdf",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(content),
      size: content.byteLength,
    });

    mocks.clipboardWrite.mockResolvedValue(undefined);
    const expectedUri = pathToFileURL(filePath, { windows: false }).toString();

    const origOpen = fs.promises.open.bind(fs.promises);
    const closeSpy = vi.fn();
    const openSpy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await origOpen(...args);
      const origClose = handle.close.bind(handle);
      handle.close = (async () => {
        closeSpy();
        return origClose();
      }) as typeof handle.close;
      return handle;
    });

    const { win } = makeMockWindow();
    const linuxService = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    linuxService.registerIpc();
    const linuxHandler = mocks.ipcHandlers.get("media-download-copy-file")!;

    const linuxResult = await linuxHandler(makeIpcEvent(), { clientId: "alice", mediaKey });
    expect(linuxResult).toEqual({ ok: true });
    expect(Object.keys(linuxResult as Record<string, unknown>)).toEqual(["ok"]);
    expect(JSON.stringify(linuxResult)).not.toContain(downloadsDir);

    const darwinService = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
      platform: "darwin",
    });
    darwinService.registerIpc();
    const darwinHandler = mocks.ipcHandlers.get("media-download-copy-file")!;
    expect(await darwinHandler(makeIpcEvent(), { clientId: "alice", mediaKey })).toEqual({ ok: true });

    const win32Service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
      platform: "win32",
    });
    win32Service.registerIpc();
    const win32Handler = mocks.ipcHandlers.get("media-download-copy-file")!;
    expect(await win32Handler(makeIpcEvent(), { clientId: "alice", mediaKey })).toEqual({ ok: true });
    openSpy.mockRestore();

    expect(closeSpy).toHaveBeenCalledTimes(3);
    expect(mocks.clipboardWrite).toHaveBeenCalledTimes(3);

    const linuxItems = mocks.clipboardWrite.mock.calls[0]?.[0] as InstanceType<
      typeof mocks.ClipboardItem
    >[];
    expect(linuxItems).toHaveLength(1);
    expect(linuxItems[0]?.items["text/plain"]).toBeUndefined();
    const uriListBlob = linuxItems[0]?.items["text/uri-list"] as Blob;
    const gnomeBlob = linuxItems[0]?.items[
      'electron application/osclipboard;format="x-special/gnome-copied-files"'
    ] as Blob;
    expect(uriListBlob).toBeInstanceOf(Blob);
    expect(gnomeBlob).toBeInstanceOf(Blob);
    expect(await uriListBlob.text()).toBe(`${expectedUri}\r\n`);
    expect(await gnomeBlob.text()).toBe(`copy\n${expectedUri}`);

    const darwinItems = mocks.clipboardWrite.mock.calls[1]?.[0] as InstanceType<
      typeof mocks.ClipboardItem
    >[];
    expect(darwinItems).toHaveLength(1);
    expect(darwinItems[0]?.items["text/plain"]).toBeUndefined();
    const macBlob = darwinItems[0]?.items["text/uri-list"] as Blob;
    expect(macBlob).toBeInstanceOf(Blob);
    expect(await macBlob.text()).toBe(`${expectedUri}\r\n`);

    const win32Items = mocks.clipboardWrite.mock.calls[2]?.[0] as InstanceType<
      typeof mocks.ClipboardItem
    >[];
    expect(win32Items).toHaveLength(1);
    expect(win32Items[0]?.items["text/plain"]).toBeUndefined();
    const winBlob = win32Items[0]?.items["text/uri-list"] as Blob;
    expect(winBlob).toBeInstanceOf(Blob);
    expect(await winBlob.text()).toBe(
      `${pathToFileURL(filePath, { windows: true }).toString()}\r\n`,
    );
  });

  it("enforces trust, request validation, account binding, and assertMayWrite before disk or clipboard access", async () => {
    const { win } = makeMockWindow();
    let trusted = true;
    let allowWrite = true;
    const service = new MediaDownloadService({
      assertMayWrite: () => {
        if (!allowWrite) throw new Error("Account retirement in progress");
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => trusted,
      platform: "linux",
    });
    service.registerIpc();
    const copyFileHandler = mocks.ipcHandlers.get("media-download-copy-file")!;
    const validKey = makeMediaKey("alice", "copy-file-validation");

    trusted = false;
    await expect(copyFileHandler(makeIpcEvent(), { clientId: "alice", mediaKey: validKey }))
      .rejects.toThrow("untrusted sender");
    trusted = true;

    await expect(copyFileHandler(makeIpcEvent(), null)).rejects.toThrow(
      "Invalid media download copy file request",
    );
    await expect(copyFileHandler(makeIpcEvent(), [])).rejects.toThrow(
      "Invalid media download copy file request",
    );
    await expect(copyFileHandler(makeIpcEvent(), { clientId: "", mediaKey: validKey }))
      .rejects.toThrow("Invalid client id");
    await expect(copyFileHandler(makeIpcEvent(), { clientId: "a".repeat(513), mediaKey: validKey }))
      .rejects.toThrow("Invalid client id");
    await expect(copyFileHandler(makeIpcEvent(), { clientId: "alice", mediaKey: "bad-key" }))
      .rejects.toThrow("Invalid media download key");
    await expect(copyFileHandler(makeIpcEvent(), { clientId: "bob", mediaKey: validKey }))
      .rejects.toThrow("does not match account");

    allowWrite = false;
    await expect(copyFileHandler(makeIpcEvent(), { clientId: "alice", mediaKey: validKey }))
      .rejects.toThrow("Account retirement in progress");

    expect(mocks.clipboardWrite).not.toHaveBeenCalled();
  });

  it("rejects missing, deleted, symlinked, tampered, and post-open mutated files, invalidating the registry without leaking paths", async () => {
    const { win } = makeMockWindow();
    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const copyFileHandler = mocks.ipcHandlers.get("media-download-copy-file")!;

    // 1. Missing record.
    await expect(
      copyFileHandler(makeIpcEvent(), {
        clientId: "alice",
        mediaKey: makeMediaKey("alice", "copy-file-never-downloaded"),
      }),
    ).rejects.toThrow("[missing]");

    // 2. Deleted file on disk invalidates record.
    const deletedPath = path.join(downloadsDir, "deleted-secret.pdf");
    const bytes = Buffer.from("verified-bytes-for-copy-file");
    await writeFile(deletedPath, bytes);
    const deletedKey = makeMediaKey("alice", "copy-file-deleted");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: deletedPath,
      filename: "deleted-secret.pdf",
      generation: downloadGeneration("alice"),
      mediaKey: deletedKey,
      sha256: sha256Hex(bytes),
      size: bytes.byteLength,
    });
    await rm(deletedPath);
    let deletedErr: unknown;
    try {
      await copyFileHandler(makeIpcEvent(), { clientId: "alice", mediaKey: deletedKey });
    } catch (error) {
      deletedErr = error;
    }
    expect((deletedErr as Error).message).toBe("[missing] Media download not found");
    expect((deletedErr as Error).message).not.toContain(deletedPath);
    expect(await getMediaDownloadStatus(deletedKey)).toMatchObject({ downloaded: false });

    // 3. Symlink target rejected via O_NOFOLLOW.
    const realFile = path.join(downloadsDir, "real-doc.pdf");
    const linkFile = path.join(downloadsDir, "link-doc.pdf");
    await writeFile(realFile, bytes);
    await symlink(realFile, linkFile);
    const symKey = makeMediaKey("alice", "copy-file-symlink");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: linkFile,
      filename: "link-doc.pdf",
      generation: downloadGeneration("alice"),
      mediaKey: symKey,
      sha256: sha256Hex(bytes),
      size: bytes.byteLength,
    });
    await expect(copyFileHandler(makeIpcEvent(), { clientId: "alice", mediaKey: symKey }))
      .rejects.toThrow("[missing]");
    expect(await getMediaDownloadStatus(symKey)).toMatchObject({ downloaded: false });

    // 4. Externally tampered file rejected and invalidated.
    const tamperedPath = path.join(downloadsDir, "tampered-doc.pdf");
    await writeFile(tamperedPath, bytes);
    const tamperedKey = makeMediaKey("alice", "copy-file-tampered");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: tamperedPath,
      filename: "tampered-doc.pdf",
      generation: downloadGeneration("alice"),
      mediaKey: tamperedKey,
      sha256: sha256Hex(bytes),
      size: bytes.byteLength,
    });
    await writeFile(tamperedPath, Buffer.from("tampered-evil-payload-bytes!"));
    await expect(copyFileHandler(makeIpcEvent(), { clientId: "alice", mediaKey: tamperedKey }))
      .rejects.toThrow("[missing]");
    expect(await getMediaDownloadStatus(tamperedKey)).toMatchObject({ downloaded: false });

    // 5. Post-open fstat tamper (inode metadata drifts between open and re-stat) invalidates record & closes fd.
    const postStatPath = path.join(downloadsDir, "post-stat-tamper.pdf");
    await writeFile(postStatPath, bytes);
    const postStatKey = makeMediaKey("alice", "copy-file-post-stat");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: postStatPath,
      filename: "post-stat-tamper.pdf",
      generation: downloadGeneration("alice"),
      mediaKey: postStatKey,
      sha256: sha256Hex(bytes),
      size: bytes.byteLength,
    });
    const origOpen = fs.promises.open.bind(fs.promises);
    const closeSpy = vi.fn();
    const openSpy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await origOpen(...args);
      if (args[0] === postStatPath) {
        const origStat = handle.stat.bind(handle);
        let statCalls = 0;
        handle.stat = (async (opts?: unknown) => {
          statCalls += 1;
          const result = await origStat(opts as { bigint: true });
          // First two stats belong to openRegularFileReadOnly + verifyOpenedHandle; 3rd is handleCopyFileRequest re-stat.
          if (statCalls >= 3) {
            return { ...result, isFile: () => true, mtimeNs: result.mtimeNs + 1n };
          }
          return result;
        }) as typeof handle.stat;
        const origClose = handle.close.bind(handle);
        handle.close = (async () => {
          closeSpy();
          return origClose();
        }) as typeof handle.close;
      }
      return handle;
    });
    await expect(copyFileHandler(makeIpcEvent(), { clientId: "alice", mediaKey: postStatKey }))
      .rejects.toThrow("[missing]");
    openSpy.mockRestore();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(await getMediaDownloadStatus(postStatKey)).toMatchObject({ downloaded: false });

    // 6. Path unlinked/swapped after open before lstat invalidates record & closes fd.
    const swapPath = path.join(downloadsDir, "swap-race.pdf");
    await writeFile(swapPath, bytes);
    const swapKey = makeMediaKey("alice", "copy-file-swap-race");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath: swapPath,
      filename: "swap-race.pdf",
      generation: downloadGeneration("alice"),
      mediaKey: swapKey,
      sha256: sha256Hex(bytes),
      size: bytes.byteLength,
    });
    const origLstat = fs.promises.lstat.bind(fs.promises);
    const lstatSpy = vi.spyOn(fs.promises, "lstat").mockImplementation(async (targetPath, opts) => {
      if (targetPath === swapPath) {
        await rm(swapPath, { force: true });
        await symlink(realFile, swapPath);
      }
      return origLstat(targetPath, opts as { bigint: true });
    });
    await expect(copyFileHandler(makeIpcEvent(), { clientId: "alice", mediaKey: swapKey }))
      .rejects.toThrow("[missing]");
    lstatSpy.mockRestore();
    expect(await getMediaDownloadStatus(swapKey)).toMatchObject({ downloaded: false });

    expect(mocks.clipboardWrite).not.toHaveBeenCalled();
  });

  it("aborts before clipboard write if downloadGeneration bumps or assertMayWrite flips mid-flight", async () => {
    const filePath = path.join(downloadsDir, "retiring-doc.pdf");
    const bytes = Buffer.from("account-retirement-race-bytes");
    await writeFile(filePath, bytes);
    const mediaKey = makeMediaKey("alice", "copy-file-retirement-gen");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "retiring-doc.pdf",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(bytes),
      size: bytes.byteLength,
    });

    let allowWrite = true;
    const { win } = makeMockWindow();
    const service = new MediaDownloadService({
      assertMayWrite: () => {
        if (!allowWrite) throw new Error("Account retirement in progress");
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const copyFileHandler = mocks.ipcHandlers.get("media-download-copy-file")!;

    // 1. Account generation bumps while re-stat is in flight.
    const origOpen = fs.promises.open.bind(fs.promises);
    const openSpy1 = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await origOpen(...args);
      if (args[0] === filePath) {
        const origStat = handle.stat.bind(handle);
        let calls = 0;
        handle.stat = (async (opts?: unknown) => {
          calls += 1;
          const res = await origStat(opts as { bigint: true });
          if (calls === 3) {
            await clearAccountDownloads("alice");
          }
          return res;
        }) as typeof handle.stat;
      }
      return handle;
    });
    await expect(copyFileHandler(makeIpcEvent(), { clientId: "alice", mediaKey }))
      .rejects.toThrow("[missing]");
    openSpy1.mockRestore();
    expect(mocks.clipboardWrite).not.toHaveBeenCalled();

    // 2. Re-record and flip assertMayWrite after disk verification but before clipboard write.
    const mediaKey2 = makeMediaKey("alice", "copy-file-retirement-guard");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "retiring-doc.pdf",
      generation: downloadGeneration("alice"),
      mediaKey: mediaKey2,
      sha256: sha256Hex(bytes),
      size: bytes.byteLength,
    });
    const openSpy2 = vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
      const handle = await origOpen(...args);
      if (args[0] === filePath) {
        const origStat = handle.stat.bind(handle);
        let calls = 0;
        handle.stat = (async (opts?: unknown) => {
          calls += 1;
          const res = await origStat(opts as { bigint: true });
          if (calls === 3) {
            allowWrite = false;
          }
          return res;
        }) as typeof handle.stat;
      }
      return handle;
    });
    await expect(copyFileHandler(makeIpcEvent(), { clientId: "alice", mediaKey: mediaKey2 }))
      .rejects.toThrow("Account retirement in progress");
    openSpy2.mockRestore();
    expect(mocks.clipboardWrite).not.toHaveBeenCalled();
  });

  it("propagates [unsupported_platform] and sanitizes unexpected clipboard write errors without leaking local paths", async () => {
    const filePath = path.join(downloadsDir, "private-contract.pdf");
    const bytes = Buffer.from("private-contract-bytes");
    await writeFile(filePath, bytes);
    const mediaKey = makeMediaKey("alice", "copy-file-error-sanitization");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "private-contract.pdf",
      generation: downloadGeneration("alice"),
      mediaKey,
      sha256: sha256Hex(bytes),
      size: bytes.byteLength,
    });

    const { win } = makeMockWindow();
    const unsupportedService = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
      platform: "freebsd",
    });
    unsupportedService.registerIpc();
    const unsupportedHandler = mocks.ipcHandlers.get("media-download-copy-file")!;

    let unsupportedErr: unknown;
    try {
      await unsupportedHandler(makeIpcEvent(), { clientId: "alice", mediaKey });
    } catch (error) {
      unsupportedErr = error;
    }
    expect((unsupportedErr as Error).message).toContain("[unsupported_platform]");
    expect((unsupportedErr as Error).message).not.toContain(filePath);
    expect(mocks.clipboardWrite).not.toHaveBeenCalled();

    const linuxService = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    linuxService.registerIpc();
    const linuxHandler = mocks.ipcHandlers.get("media-download-copy-file")!;

    mocks.clipboardWrite.mockRejectedValueOnce(
      new Error(`X11 clipboard error while writing ${filePath}`),
    );
    let writeErr: unknown;
    try {
      await linuxHandler(makeIpcEvent(), { clientId: "alice", mediaKey });
    } catch (error) {
      writeErr = error;
    }
    expect((writeErr as Error).message).toBe("[clipboard_failed] Could not copy file to clipboard");
    expect((writeErr as Error).message).not.toContain(filePath);
    expect((writeErr as Error).message).not.toContain("private-contract.pdf");
  });

  it("preserves resumable metadata on synchronous start_media_download failure for an existing partial, and scrubs speculative entries for fresh failures", async () => {
    const { send, win } = makeMockWindow();
    const existingKey = makeMediaKey("alice", "sync-fail-existing-partial");
    const freshKey = makeMediaKey("alice", "sync-fail-fresh");
    let startCall = 0;

    const invokeSidecar = vi.fn(async (command: string) => {
      if (command === "start_media_download") {
        startCall += 1;
        if (startCall === 1) {
          return { started: true };
        }
        return Promise.reject({
          code: "TooManyConcurrentDownloads",
          kind: "Other",
          message: "Too many downloads in progress.",
        });
      }
      if (command === "list_resumable_media_downloads") {
        return [
          {
            bytesReceived: 5_000,
            resumeKey: mediaDownloadResumeKey(existingKey),
            totalBytes: 10_000,
            updatedAtMs: 1_700_000_000_000,
          },
          {
            bytesReceived: 0,
            resumeKey: mediaDownloadResumeKey(freshKey),
            totalBytes: 10_000,
            updatedAtMs: 1_700_000_000_001,
          },
        ];
      }
      return undefined;
    });

    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar,
      isTrustedIpcSender: () => true,
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;
    const resumableListHandler = mocks.ipcHandlers.get("media-download-resumable-list")!;

    // First attempt starts and fails with a resumable partial on disk.
    const started = (await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "movie.mkv",
      mediaKey: existingKey,
      url: "mxc://example.org/movie-mkv",
    })) as { downloadId: string };
    service.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: started.downloadId,
        outcome: {
          bytesReceived: 5_000,
          code: "network",
          message: "reset",
          resumable: true,
          status: "failed",
          totalBytes: 10_000,
        },
      },
    });
    await service.waitForPendingPublishes();
    send.mockClear();

    // Resuming hits TooManyConcurrentDownloads synchronously -> emitted finished event preserves resumable: true.
    const resumeFail = await startHandler(makeIpcEvent(), {
      clientId: "alice",
      discardPartial: false,
      filename: "movie.mkv",
      mediaKey: existingKey,
      url: "mxc://example.org/movie-mkv",
    });
    expect(resumeFail).toMatchObject({
      code: "too_many_concurrent_downloads",
      state: "failed",
    });
    expect(send).toHaveBeenCalledWith(
      "media-download-finished",
      expect.objectContaining({
        code: "too_many_concurrent_downloads",
        mediaKey: existingKey,
        resumable: true,
        state: "failed",
      }),
    );

    // Fresh download hitting TooManyConcurrentDownloads synchronously does NOT emit resumable: true
    // and removes its speculative resumable-downloads.json entry.
    send.mockClear();
    const freshFail = await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "fresh.bin",
      mediaKey: freshKey,
      url: "mxc://example.org/fresh-bin",
    });
    expect(freshFail).toMatchObject({
      code: "too_many_concurrent_downloads",
      state: "failed",
    });
    const freshFinishedCall = send.mock.calls.find(
      (call) => call[0] === "media-download-finished",
    );
    const freshFinished = freshFinishedCall?.[1] as Record<string, unknown> | undefined;
    expect(freshFinished?.mediaKey).toBe(freshKey);
    expect(freshFinished?.resumable).toBeUndefined();

    const listed = await resumableListHandler(makeIpcEvent(), { clientId: "alice" });
    expect(listed).toEqual([
      expect.objectContaining({
        bytesReceived: 5_000,
        filename: "movie.mkv",
        mediaKey: existingKey,
        totalBytes: 10_000,
      }),
    ]);
  });

  it("awaits in-flight local saving publishes in prepareForShutdown without sending cancel_download, aborts pending Save As dialogs, preserves resumable index, and stays re-entrant after rollback", async () => {
    const resumablePath = path.join(userDataDir, "account-storage", "resumable-downloads.json");
    await rm(resumablePath, { force: true });
    clearResumableDownloadIndexCache();

    const { send, win } = makeMockWindow();
    const cancelSidecarDownload = vi.fn();
    let releaseLocalCopy!: () => void;
    let copyStarted!: () => void;
    const copyStartedPromise = new Promise<void>((resolve) => {
      copyStarted = resolve;
    });
    const origOpen = fs.promises.open.bind(fs.promises);
    const service = new MediaDownloadService({
      cancelSidecarDownload,
      fsOps: {
        link: async () => {
          throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
        },
        openExclusiveWrite: async (filePath) => {
          const handle = await origOpen(
            filePath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
            0o600,
          );
          if (!path.basename(filePath).startsWith(".tungstn-probe-")) {
            const origWrite = handle.write.bind(handle);
            let paused = false;
            handle.write = (async (...args: Parameters<typeof handle.write>) => {
              if (!paused) {
                paused = true;
                copyStarted();
                await new Promise<void>((resolve) => {
                  releaseLocalCopy = resolve;
                });
              }
              return origWrite(...args);
            }) as typeof handle.write;
          }
          return handle;
        },
        statfs: async () => ({ bavail: 10n * 1024n * 1024n, bsize: 4096n }),
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;

    // Job 1: finishes sidecar and enters local saving copy.
    const savingKey = makeMediaKey("alice", "shutdown-saving-job");
    const savingBytes = Buffer.from("finish-saving-cleanly-on-quit");
    const savingStart = (await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "saving-on-quit.bin",
      mediaKey: savingKey,
      url: "mxc://example.org/saving-on-quit",
    })) as { downloadId: string };
    await writeFile(path.join(stagingDir, `${savingStart.downloadId}.verified`), savingBytes);
    service.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: savingStart.downloadId,
        outcome: {
          sha256: sha256Hex(savingBytes),
          size: savingBytes.byteLength,
          stagedFilename: `${savingStart.downloadId}.verified`,
          status: "completed",
        },
      },
    });
    await copyStartedPromise;

    // Job 2: actively downloading in sidecar.
    const activeKey = makeMediaKey("alice", "shutdown-active-sidecar");
    const activeStart = (await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "active-on-quit.bin",
      mediaKey: activeKey,
      url: "mxc://example.org/active-on-quit",
    })) as { downloadId: string };

    // Job 3: open Save As dialog awaiting user choice.
    let resolveDialog!: (value: { canceled: boolean; filePath?: string }) => void;
    mocks.showSaveDialog.mockImplementationOnce(
      () => new Promise((resolve) => { resolveDialog = resolve; }),
    );
    const dialogKey = makeMediaKey("alice", "shutdown-save-as-dialog");
    const dialogPromise = startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "dialog-on-quit.bin",
      mediaKey: dialogKey,
      saveAs: true,
      url: "mxc://example.org/dialog-on-quit",
    });

    send.mockClear();
    const shutdownPromise = service.prepareForShutdown(2_000);
    // Give the local publish a moment to finish while prepareForShutdown waits.
    releaseLocalCopy();
    await shutdownPromise;

    // Resolve the aborted Save As dialog afterwards -> returns cancelled without starting sidecar.
    resolveDialog({ canceled: false, filePath: path.join(downloadsDir, "dialog-on-quit.bin") });
    expect(await dialogPromise).toEqual({ state: "cancelled" });

    // Local saving publish finished cleanly!
    expect(await readFile(path.join(downloadsDir, "saving-on-quit.bin"))).toEqual(savingBytes);
    expect((await getMediaDownloadStatus(savingKey)).downloaded).toBe(true);
    expect(send).toHaveBeenCalledWith(
      "media-download-finished",
      expect.objectContaining({ mediaKey: savingKey, state: "completed" }),
    );

    // Sidecar-active job was NEVER sent cancel_download, transitioned to sidecar_restarted (not cancelled),
    // and retained its resumable-downloads.json entry for resumeCore/restart hydration!
    expect(cancelSidecarDownload).not.toHaveBeenCalled();
    const activeEvent = send.mock.calls.find(
      (call) => call[0] === "media-download-finished" && (call[1] as { mediaKey?: string }).mediaKey === activeKey,
    )?.[1] as Record<string, unknown> | undefined;
    expect(activeEvent).toMatchObject({
      code: "sidecar_restarted",
      downloadId: activeStart.downloadId,
      mediaKey: activeKey,
      state: "failed",
    });
    expect(activeEvent?.resumable).toBeUndefined();
    const diskIndex = JSON.parse(await readFile(resumablePath, "utf8")) as Record<string, unknown>;
    expect(diskIndex[mediaDownloadResumeKey(activeKey)]).toBeDefined();

    // Service remains 100% re-entrant after rollback (QuitPreparation.resumeCore).
    const resumed = (await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "active-on-quit.bin",
      mediaKey: activeKey,
      url: "mxc://example.org/active-on-quit",
    })) as { downloadId: string; state: string };
    expect(resumed.downloadId).toBeTruthy();
    expect(resumed.state).toBe("queued");

    // Verify main.ts wires stopCore -> await mediaDownloads.prepareForShutdown() before sidecarService.dispose().
    const mainSource = await readFile(path.resolve(__dirname, "main.ts"), "utf8");
    const stopCoreIdx = mainSource.indexOf("stopCore: async () =>");
    const stopCoreBody = mainSource.slice(stopCoreIdx, stopCoreIdx + 600);
    expect(stopCoreBody.indexOf("await mediaDownloads.prepareForShutdown()")).toBeGreaterThan(0);
    expect(stopCoreBody.indexOf("await mediaDownloads.prepareForShutdown()")).toBeLessThan(
      stopCoreBody.indexOf("await sidecarService.dispose()"),
    );
  });

  it("aborts stalled local saving publish cleanly when prepareForShutdown bounded timeout expires", async () => {
    const { send, win } = makeMockWindow();
    let releaseStalled!: () => void;
    let writeStarted!: () => void;
    const writeStartedPromise = new Promise<void>((resolve) => {
      writeStarted = resolve;
    });
    const origOpen = fs.promises.open.bind(fs.promises);
    const service = new MediaDownloadService({
      fsOps: {
        link: async () => {
          throw Object.assign(new Error("EOPNOTSUPP"), { code: "EOPNOTSUPP" });
        },
        openExclusiveWrite: async (filePath) => {
          const handle = await origOpen(
            filePath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
            0o600,
          );
          if (!path.basename(filePath).startsWith(".tungstn-probe-")) {
            const origWrite = handle.write.bind(handle);
            let stalledOnce = false;
            handle.write = (async (...args: Parameters<typeof handle.write>) => {
              if (!stalledOnce) {
                stalledOnce = true;
                writeStarted();
                await new Promise<void>((resolve) => {
                  releaseStalled = resolve;
                });
              }
              return origWrite(...args);
            }) as typeof handle.write;
          }
          return handle;
        },
        statfs: async () => ({ bavail: 10n * 1024n * 1024n, bsize: 4096n }),
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;

    const bytes = Buffer.alloc(128 * 1024, 0xab);
    const key = makeMediaKey("alice", "stalled-saving-shutdown");
    const started = (await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "stalled.bin",
      mediaKey: key,
      url: "mxc://example.org/stalled",
    })) as { downloadId: string };
    await writeFile(path.join(stagingDir, `${started.downloadId}.verified`), bytes);
    service.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: started.downloadId,
        outcome: {
          sha256: sha256Hex(bytes),
          size: bytes.byteLength,
          stagedFilename: `${started.downloadId}.verified`,
          status: "completed",
        },
      },
    });
    await writeStartedPromise;

    send.mockClear();
    await service.prepareForShutdown(25);
    releaseStalled();
    await service.waitForPendingPublishes();

    // Emitted exactly once (no duplicate emit from catch block) and cleaned up partial & staged files.
    const finishEvents = send.mock.calls.filter(
      (call) => call[0] === "media-download-finished" && (call[1] as { mediaKey?: string }).mediaKey === key,
    );
    expect(finishEvents).toHaveLength(1);
    expect(finishEvents[0]?.[1]).toMatchObject({ mediaKey: key, state: "cancelled" });
    expect(await fs.promises.readdir(downloadsDir)).toEqual([]);
    expect(await fs.promises.readdir(stagingDir)).toEqual([]);
  });

  it("skips saving-phase jobs in handleSidecarStopped and omits resumable flag on interrupted sidecar jobs", async () => {
    const { send, win } = makeMockWindow();
    let releaseSaving!: () => void;
    let savingStarted!: () => void;
    const savingStartedPromise = new Promise<void>((resolve) => {
      savingStarted = resolve;
    });
    const origOpen = fs.promises.open.bind(fs.promises);
    const service = new MediaDownloadService({
      fsOps: {
        link: async () => {
          throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
        },
        openExclusiveWrite: async (filePath) => {
          const handle = await origOpen(
            filePath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
            0o600,
          );
          if (!path.basename(filePath).startsWith(".tungstn-probe-")) {
            const origWrite = handle.write.bind(handle);
            let paused = false;
            handle.write = (async (...args: Parameters<typeof handle.write>) => {
              if (!paused) {
                paused = true;
                savingStarted();
                await new Promise<void>((resolve) => {
                  releaseSaving = resolve;
                });
              }
              return origWrite(...args);
            }) as typeof handle.write;
          }
          return handle;
        },
        statfs: async () => ({ bavail: 10n * 1024n * 1024n, bsize: 4096n }),
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;

    // Job 1 enters local saving phase.
    const savingKey = makeMediaKey("alice", "saving-survives-sidecar-stop");
    const savingBytes = Buffer.from("saving-must-survive-sidecar-crash");
    const savingStart = (await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "survives.bin",
      mediaKey: savingKey,
      url: "mxc://example.org/survives",
    })) as { downloadId: string };
    await writeFile(path.join(stagingDir, `${savingStart.downloadId}.verified`), savingBytes);
    service.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: savingStart.downloadId,
        outcome: {
          sha256: sha256Hex(savingBytes),
          size: savingBytes.byteLength,
          stagedFilename: `${savingStart.downloadId}.verified`,
          status: "completed",
        },
      },
    });
    await savingStartedPromise;

    // Job 2 is still downloading in sidecar with bytesReceived > 0.
    const crashedKey = makeMediaKey("alice", "crashed-before-meta-flush");
    const crashedStart = (await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "crashed.bin",
      mediaKey: crashedKey,
      url: "mxc://example.org/crashed",
    })) as { downloadId: string };
    service.handleSidecarEvent({
      domain: "MediaDownloadProgress",
      payload: {
        bytesReceived: 123_456,
        clientId: "alice",
        downloadId: crashedStart.downloadId,
        phase: "downloading",
        totalBytes: 999_999,
      },
    });

    send.mockClear();
    service.handleSidecarStopped();

    // Job 1 (saving) is still active until copy completes; Job 2 emitted sidecar_restarted WITHOUT resumable: true!
    expect(service.activeDownloads).toBe(1);
    const crashedEvent = send.mock.calls.find(
      (call) => call[0] === "media-download-finished" && (call[1] as { mediaKey?: string }).mediaKey === crashedKey,
    )?.[1] as Record<string, unknown> | undefined;
    expect(crashedEvent).toMatchObject({
      code: "sidecar_restarted",
      downloadId: crashedStart.downloadId,
      mediaKey: crashedKey,
      state: "failed",
    });
    expect(crashedEvent?.resumable).toBeUndefined();

    // Let Job 1 finish saving -> completes cleanly!
    releaseSaving();
    await service.waitForPendingPublishes();
    expect(service.activeDownloads).toBe(0);
    expect(await readFile(path.join(downloadsDir, "survives.bin"))).toEqual(savingBytes);
    expect(send).toHaveBeenCalledWith(
      "media-download-finished",
      expect.objectContaining({ mediaKey: savingKey, state: "completed" }),
    );
  });

  it("fails with integrity_mismatch across all 3 copy-publish sites when copiedSha256 !== expectedSha256 without overwriting or committing", async () => {
    const { send, win } = makeMockWindow();
    const expectedBytes = Buffer.from("expected-verified-bytes-123456");
    const corruptedBytes = Buffer.from("CORRUPTD-verified-bytes-123456");
    expect(expectedBytes.byteLength).toBe(corruptedBytes.byteLength);
    const expectedHash = sha256Hex(expectedBytes);

    // Site 1: publishSaveAs replacing an existing file -> original file stays intact, temp cleaned up.
    const existingTarget = path.join(downloadsDir, "save-as-integrity.txt");
    await writeFile(existingTarget, "untouched-original-file");
    mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: existingTarget });

    const saveAsService = new MediaDownloadService({
      fsOps: {
        statfs: async () => ({ bavail: 10n * 1024n * 1024n, bsize: 4096n }),
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    saveAsService.registerIpc();
    const saveAsStart = mocks.ipcHandlers.get("media-download-start")!;
    const key1 = makeMediaKey("alice", "integrity-site-1");
    const started1 = (await saveAsStart(makeIpcEvent(), {
      clientId: "alice",
      filename: "save-as-integrity.txt",
      mediaKey: key1,
      saveAs: true,
      url: "mxc://example.org/integrity-1",
    })) as { downloadId: string };
    await writeFile(path.join(stagingDir, `${started1.downloadId}.verified`), corruptedBytes);
    send.mockClear();
    saveAsService.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: started1.downloadId,
        outcome: {
          sha256: expectedHash,
          size: expectedBytes.byteLength,
          stagedFilename: `${started1.downloadId}.verified`,
          status: "completed",
        },
      },
    });
    await saveAsService.waitForPendingPublishes();
    expect(send).toHaveBeenCalledWith(
      "media-download-finished",
      expect.objectContaining({ code: "integrity_mismatch", mediaKey: key1, state: "failed" }),
    );
    expect(await readFile(existingTarget, "utf8")).toBe("untouched-original-file");
    expect((await getMediaDownloadStatus(key1)).downloaded).toBe(false);
    expect(await fs.promises.readdir(downloadsDir)).toEqual(["save-as-integrity.txt"]);
    expect(await fs.promises.readdir(stagingDir)).toEqual([]);

    // Site 2: copyPublishNonOverwriting (hardlink-capable destination after EXDEV).
    const exdevHardlinkService = new MediaDownloadService({
      fsOps: {
        link: async (src, dst) => {
          if (src.startsWith(stagingDir)) throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
          return fs.promises.link(src, dst);
        },
        statfs: async () => ({ bavail: 10n * 1024n * 1024n, bsize: 4096n }),
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    exdevHardlinkService.registerIpc();
    const start2 = mocks.ipcHandlers.get("media-download-start")!;
    const key2 = makeMediaKey("alice", "integrity-site-2");
    const started2 = (await start2(makeIpcEvent(), {
      clientId: "alice",
      filename: "exdev-corrupt.bin",
      mediaKey: key2,
      url: "mxc://example.org/integrity-2",
    })) as { downloadId: string };
    await writeFile(path.join(stagingDir, `${started2.downloadId}.verified`), corruptedBytes);
    send.mockClear();
    exdevHardlinkService.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: started2.downloadId,
        outcome: {
          sha256: expectedHash,
          size: expectedBytes.byteLength,
          stagedFilename: `${started2.downloadId}.verified`,
          status: "completed",
        },
      },
    });
    await exdevHardlinkService.waitForPendingPublishes();
    expect(send).toHaveBeenCalledWith(
      "media-download-finished",
      expect.objectContaining({ code: "integrity_mismatch", mediaKey: key2, state: "failed" }),
    );
    expect((await getMediaDownloadStatus(key2)).downloaded).toBe(false);
    expect(await fs.promises.readdir(downloadsDir)).toEqual(["save-as-integrity.txt"]);
    expect(await fs.promises.readdir(stagingDir)).toEqual([]);

    // Site 3: copyPublishNonOverwriting (non-hardlink FAT32/exFAT direct exclusive target).
    const fat32Service = new MediaDownloadService({
      fsOps: {
        link: async () => {
          throw Object.assign(new Error("EOPNOTSUPP"), { code: "EOPNOTSUPP" });
        },
        statfs: async () => ({ bavail: 10n * 1024n * 1024n, bsize: 4096n }),
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar: vi.fn().mockResolvedValue({}),
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    fat32Service.registerIpc();
    const start3 = mocks.ipcHandlers.get("media-download-start")!;
    const key3 = makeMediaKey("alice", "integrity-site-3");
    const started3 = (await start3(makeIpcEvent(), {
      clientId: "alice",
      filename: "fat32-corrupt.bin",
      mediaKey: key3,
      url: "mxc://example.org/integrity-3",
    })) as { downloadId: string };
    await writeFile(path.join(stagingDir, `${started3.downloadId}.verified`), corruptedBytes);
    send.mockClear();
    fat32Service.handleSidecarEvent({
      domain: "MediaDownloadFinished",
      payload: {
        clientId: "alice",
        downloadId: started3.downloadId,
        outcome: {
          sha256: expectedHash,
          size: expectedBytes.byteLength,
          stagedFilename: `${started3.downloadId}.verified`,
          status: "completed",
        },
      },
    });
    await fat32Service.waitForPendingPublishes();
    expect(send).toHaveBeenCalledWith(
      "media-download-finished",
      expect.objectContaining({ code: "integrity_mismatch", mediaKey: key3, state: "failed" }),
    );
    expect((await getMediaDownloadStatus(key3)).downloaded).toBe(false);
    expect(await fs.promises.readdir(downloadsDir)).toEqual(["save-as-integrity.txt"]);
    expect(await fs.promises.readdir(stagingDir)).toEqual([]);
  });

  it("re-checks generation and assertMayWrite after async clipboard image decode in handleCopyImageRequest", async () => {
    const filePath = path.join(downloadsDir, "post-decode-race.png");
    const sourceBytes = Buffer.from("RIFFxxxxWEBPpost-decode-race");
    const cleanPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11]);
    await writeFile(filePath, sourceBytes);

    let allowWrite = true;
    const { win } = makeMockWindow();
    const service = new MediaDownloadService({
      assertMayWrite: () => {
        if (!allowWrite) throw new Error("Account retirement in progress");
      },
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const copyHandler = mocks.ipcHandlers.get("media-download-copy-image")!;

    // 1. Account generation bumps while utility-process decode is running -> clipboard.write never called.
    const key1 = makeMediaKey("alice", "copy-image-gen-race");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "post-decode-race.png",
      generation: downloadGeneration("alice"),
      mediaKey: key1,
      sha256: sha256Hex(sourceBytes),
      size: sourceBytes.byteLength,
    });
    mocks.runRemoteImage.mockImplementationOnce(async () => {
      await clearAccountDownloads("alice");
      return { animatedFrameOnly: false, png: cleanPng };
    });
    await expect(copyHandler(makeIpcEvent(), { clientId: "alice", mediaKey: key1 })).rejects.toThrow(
      "[missing]",
    );
    expect(mocks.clipboardWrite).not.toHaveBeenCalled();

    // 2. assertMayWrite flips to retired while utility-process decode is running -> clipboard.write never called.
    const key2 = makeMediaKey("alice", "copy-image-retire-race");
    await recordCompletedMediaDownload({
      clientId: "alice",
      filePath,
      filename: "post-decode-race.png",
      generation: downloadGeneration("alice"),
      mediaKey: key2,
      sha256: sha256Hex(sourceBytes),
      size: sourceBytes.byteLength,
    });
    mocks.runRemoteImage.mockImplementationOnce(async () => {
      allowWrite = false;
      return { animatedFrameOnly: false, png: cleanPng };
    });
    await expect(copyHandler(makeIpcEvent(), { clientId: "alice", mediaKey: key2 })).rejects.toThrow(
      "Account retirement in progress",
    );
    expect(mocks.clipboardWrite).not.toHaveBeenCalled();
  });

  it("invokes sidecar discard BEFORE removing resumable index entry and retains index entry when sidecar discard fails", async () => {
    const resumablePath = path.join(userDataDir, "account-storage", "resumable-downloads.json");
    await rm(resumablePath, { force: true });
    clearResumableDownloadIndexCache();

    const { win } = makeMockWindow();
    const mediaKey = makeMediaKey("alice", "discard-ordering-check");
    const resumeKey = mediaDownloadResumeKey(mediaKey);
    let presentDuringSidecarCall = false;

    const invokeSidecar = vi.fn(async (command: string) => {
      if (command === "start_media_download") return {};
      if (command === "discard_resumable_media_download") {
        const disk = JSON.parse(await readFile(resumablePath, "utf8")) as Record<string, unknown>;
        presentDuringSidecarCall = disk[resumeKey] !== undefined;
        return { removed: true };
      }
      return {};
    });

    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar,
      isTrustedIpcSender: () => true,
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;
    const discardHandler = mocks.ipcHandlers.get("media-download-discard")!;

    await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "ordered.bin",
      mediaKey,
      url: "mxc://example.org/ordered",
    });

    // Failure in sidecar discard preserves the resumable-downloads.json entry so user can retry.
    invokeSidecar.mockRejectedValueOnce(new Error("Sidecar restarting"));
    await expect(discardHandler(makeIpcEvent(), { clientId: "alice", mediaKey })).rejects.toThrow(
      "Sidecar restarting",
    );
    expect(JSON.parse(await readFile(resumablePath, "utf8"))[resumeKey]).toBeDefined();

    // Success invokes sidecar FIRST (entry still present during call), then removes entry afterwards.
    const result = await discardHandler(makeIpcEvent(), { clientId: "alice", mediaKey });
    expect(result).toEqual({ ok: true });
    expect(presentDuringSidecarCall).toBe(true);
    expect(JSON.parse(await readFile(resumablePath, "utf8"))[resumeKey]).toBeUndefined();
  });

  it("purges decrypted staging partials directly in forgetAccount even when sidecar is unavailable, propagates disk purge errors, and shares resumable index with removeRetiredAccountDownloads", async () => {
    const resumablePath = path.join(userDataDir, "account-storage", "resumable-downloads.json");
    await rm(resumablePath, { force: true });
    clearResumableDownloadIndexCache();

    const { win } = makeMockWindow();
    const invokeSidecar = vi.fn(async (command: string) => {
      if (command === "purge_account_download_partials") {
        throw new Error("Sidecar not running");
      }
      return {};
    });

    const service = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => stagingDir,
      invokeSidecar,
      isTrustedIpcSender: () => true,
      platform: "linux",
    });
    service.registerIpc();
    const startHandler = mocks.ipcHandlers.get("media-download-start")!;

    const bobKey = makeMediaKey("bob", "bob-e2ee-partial");
    const aliceKey = makeMediaKey("alice", "alice-e2ee-partial");
    const bobResume = mediaDownloadResumeKey(bobKey);
    const aliceResume = mediaDownloadResumeKey(aliceKey);

    await startHandler(makeIpcEvent(), {
      clientId: "bob",
      filename: "bob-secret.mp4",
      mediaKey: bobKey,
      url: "mxc://example.org/bob-secret",
    });
    await startHandler(makeIpcEvent(), {
      clientId: "alice",
      filename: "alice-keep.mp4",
      mediaKey: aliceKey,
      url: "mxc://example.org/alice-keep",
    });

    const bobPart = path.join(stagingDir, `tungstn-res-${bobResume}.part`);
    const bobMeta = path.join(stagingDir, `tungstn-res-${bobResume}.meta.json`);
    const alicePart = path.join(stagingDir, `tungstn-res-${aliceResume}.part`);
    const aliceMeta = path.join(stagingDir, `tungstn-res-${aliceResume}.meta.json`);
    await writeFile(bobPart, "bob-decrypted-e2ee-plaintext");
    await writeFile(bobMeta, JSON.stringify({ clientId: "bob", resumeKey: bobResume }));
    await writeFile(alicePart, "alice-decrypted-e2ee-plaintext");
    await writeFile(aliceMeta, JSON.stringify({ clientId: "alice", resumeKey: aliceResume }));

    // Sidecar rejects purge_account_download_partials, yet direct staging purge deletes bob's .part + .meta.json!
    await service.forgetAccount("bob");
    await expect(fs.promises.access(bobPart)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.promises.access(bobMeta)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.promises.access(alicePart)).resolves.toBeUndefined();
    await expect(fs.promises.access(aliceMeta)).resolves.toBeUndefined();

    // Shared owner check: removeRetiredAccountDownloads evicts alice from the SAME in-memory index so a later
    // MediaDownloadService write for carol does NOT resurrect alice in resumable-downloads.json!
    await removeRetiredAccountDownloads(new Set([hashDownloadAccountOwner("alice")]), {
      stagingDir,
    });
    await expect(fs.promises.access(alicePart)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.promises.access(aliceMeta)).rejects.toMatchObject({ code: "ENOENT" });

    const carolKey = makeMediaKey("carol", "carol-new");
    await startHandler(makeIpcEvent(), {
      clientId: "carol",
      filename: "carol.mp4",
      mediaKey: carolKey,
      url: "mxc://example.org/carol",
    });
    const diskIndex = JSON.parse(await readFile(resumablePath, "utf8")) as Record<string, unknown>;
    expect(diskIndex[aliceResume]).toBeUndefined();
    expect(diskIndex[bobResume]).toBeUndefined();
    expect(diskIndex[mediaDownloadResumeKey(carolKey)]).toBeDefined();

    // Direct staging purge errors propagate out of forgetAccount (never silently swallowed).
    const symlinkStaging = path.join(rootDir, "bad-symlink-staging");
    await rm(symlinkStaging, { force: true });
    await symlink(stagingDir, symlinkStaging);
    const failService = new MediaDownloadService({
      getDownloadsDir: () => downloadsDir,
      getMainWindow: () => win,
      getStagingDir: () => symlinkStaging,
      invokeSidecar: vi.fn().mockRejectedValue(new Error("Sidecar down")),
      isTrustedIpcSender: () => true,
    });
    await expect(failService.forgetAccount("carol")).rejects.toThrow(
      "Invalid download staging directory",
    );
  });
});
