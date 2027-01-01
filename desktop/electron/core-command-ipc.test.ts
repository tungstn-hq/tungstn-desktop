import type { IpcMainInvokeEvent } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerCoreCommandIpc } from "./core-command-ipc";
import type { QrLoginCommand } from "./qr-login";
import {
  isRemoteImageError,
  REMOTE_IMAGE_ERROR_MESSAGES,
  RemoteImageError,
} from "./remote-image-contract";

const electron = vi.hoisted(() => {
  class MockElectronClipboardItem {
    readonly items: Record<string, Blob | string>;
    constructor(items: Record<string, Blob | string>) {
      this.items = items;
    }
  }
  return {
    handle: vi.fn(),
    on: vi.fn(),
    writeText: vi.fn(),
    write: vi.fn(),
    runRemoteImage: vi.fn(),
    ClipboardItem: MockElectronClipboardItem,
  };
});
vi.mock("electron", () => ({
  ipcMain: { handle: electron.handle, on: electron.on },
  clipboard: { writeText: electron.writeText, write: electron.write },
  ClipboardItem: electron.ClipboardItem,
}));
vi.mock("./remote-image-service", () => ({
  runRemoteImage: electron.runRemoteImage,
}));

describe("production clipboard IPC", () => {
  const trusted = vi.fn();
  const event = {} as IpcMainInvokeEvent;
  let write: (event: IpcMainInvokeEvent, text: unknown) => Promise<void>;

  beforeEach(() => {
    vi.resetAllMocks();
    trusted.mockReturnValue(true);
    registerCoreCommandIpc({
      isDev: false,
      isTrustedIpcSender: trusted,
      onLogout: vi.fn(),
      sidecarInvoke: vi.fn(),
      qrLoginInvoke: vi.fn(),
    });
    write = electron.handle.mock.calls.find(([channel]) => channel === "clipboard-write-text")![1];
  });

  it("keeps IPC pending until the native write completes", async () => {
    let resolve!: () => void;
    electron.writeText.mockReturnValue(new Promise<void>((done) => { resolve = done; }));
    const settled = vi.fn();
    const result = write(event, "hello").then(settled);
    await Promise.resolve();
    expect(electron.writeText).toHaveBeenCalledExactlyOnceWith("hello");
    expect(settled).not.toHaveBeenCalled();
    resolve();
    await result;
    expect(settled).toHaveBeenCalledOnce();
  });

  it("propagates native rejection through IPC", async () => {
    let reject!: (error: Error) => void;
    const native = new Promise<void>((_resolve, fail) => { reject = fail; });
    // Consume the native promise too, so the pre-fix regression has no unhandled rejection.
    void native.catch(() => {});
    electron.writeText.mockReturnValue(native);
    const result = expect(write(event, "hello")).rejects.toThrow("native failed");
    reject(new Error("native failed"));
    await result;
  });

  it.each([undefined, null, 42, {}])("rejects invalid text %s before native access", async (text) => {
    await expect(write(event, text)).rejects.toThrow("must be a string");
    expect(electron.writeText).not.toHaveBeenCalled();
  });

  it("rejects untrusted senders before native access", async () => {
    trusted.mockReturnValue(false);
    await expect(write(event, "hello")).rejects.toThrow("untrusted sender");
    expect(electron.writeText).not.toHaveBeenCalled();
  });
});

describe("production clipboard image IPC", () => {
  const trusted = vi.fn();
  const event = {} as IpcMainInvokeEvent;
  let writeImage: (
    event: IpcMainInvokeEvent,
    bytes: unknown,
  ) => Promise<{ animatedFrameOnly: boolean }>;

  beforeEach(() => {
    vi.resetAllMocks();
    trusted.mockReturnValue(true);
    registerCoreCommandIpc({
      isDev: false,
      isTrustedIpcSender: trusted,
      onLogout: vi.fn(),
      sidecarInvoke: vi.fn(),
      qrLoginInvoke: vi.fn(),
    });
    writeImage = electron.handle.mock.calls.find(([channel]) => channel === "clipboard-write-image")![1];
  });

  it("isolates decoding through remote-image-service, writes a PNG ClipboardItem, and returns animatedFrameOnly metadata", async () => {
    const input = new Uint8Array([0x52, 0x49, 0x46, 0x46]);
    const cleanPng = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    electron.runRemoteImage.mockResolvedValue({ png: cleanPng, animatedFrameOnly: false });
    electron.write.mockResolvedValue(undefined);

    const staticResult = await writeImage(event, input);
    expect(staticResult).toEqual({ animatedFrameOnly: false });

    expect(electron.runRemoteImage).toHaveBeenCalledExactlyOnceWith(
      { kind: "clipboard" },
      Buffer.from(input),
    );
    expect(electron.write).toHaveBeenCalledTimes(1);
    const items = electron.write.mock.calls[0]?.[0] as InstanceType<typeof electron.ClipboardItem>[];
    expect(items).toHaveLength(1);
    const pngBlob = items[0]?.items["image/png"];
    expect(pngBlob).toBeInstanceOf(Blob);
    expect((pngBlob as Blob).type).toBe("image/png");
    expect(Array.from(new Uint8Array(await (pngBlob as Blob).arrayBuffer()))).toEqual(Array.from(cleanPng));

    electron.runRemoteImage.mockResolvedValueOnce({ png: cleanPng, animatedFrameOnly: true });
    const animatedResult = await writeImage(event, input);
    expect(animatedResult).toEqual({ animatedFrameOnly: true });
  });

  it("rejects empty decoded images before writing to clipboard", async () => {
    electron.runRemoteImage.mockResolvedValue({ png: Buffer.alloc(0), animatedFrameOnly: false });

    await expect(writeImage(event, new Uint8Array([1, 2, 3]))).rejects.toThrow("decode image");
    expect(electron.write).not.toHaveBeenCalled();
  });

  it.each([undefined, null, "not-bytes", new Uint8Array(0)])("rejects invalid image payload %s", async (payload) => {
    await expect(writeImage(event, payload)).rejects.toThrow("non-empty bounded byte buffer");
    expect(electron.runRemoteImage).not.toHaveBeenCalled();
    expect(electron.write).not.toHaveBeenCalled();
  });

  it("rejects untrusted senders before image processing", async () => {
    trusted.mockReturnValue(false);
    await expect(writeImage(event, new Uint8Array([1, 2, 3]))).rejects.toThrow("untrusted sender");
    expect(electron.runRemoteImage).not.toHaveBeenCalled();
    expect(electron.write).not.toHaveBeenCalled();
  });

  it("propagates typed RemoteImageError codes with sanitized tagged messages", async () => {
    electron.runRemoteImage.mockRejectedValue(
      new RemoteImageError("clipboard_png_too_large", "unsafe /tmp/secret.png"),
    );

    let caught: unknown;
    try {
      await writeImage(event, new Uint8Array([1, 2, 3]));
    } catch (error) {
      caught = error;
    }

    expect(isRemoteImageError(caught)).toBe(true);
    expect((caught as RemoteImageError).code).toBe("clipboard_png_too_large");
    expect((caught as RemoteImageError).message).toBe(
      `[clipboard_png_too_large] ${REMOTE_IMAGE_ERROR_MESSAGES.clipboard_png_too_large}`,
    );
    expect((caught as RemoteImageError).message).not.toContain("/tmp/secret.png");
    expect(electron.write).not.toHaveBeenCalled();
  });

  it("sanitizes unexpected non-RemoteImageError failures from runRemoteImage", async () => {
    electron.runRemoteImage.mockRejectedValue(
      new Error("sharp crashed reading https://private.example/secret.jpg"),
    );

    let caught: unknown;
    try {
      await writeImage(event, new Uint8Array([1, 2, 3]));
    } catch (error) {
      caught = error;
    }

    expect(isRemoteImageError(caught)).toBe(true);
    expect((caught as RemoteImageError).code).toBe("worker_failed");
    expect((caught as RemoteImageError).message).toBe(
      `[worker_failed] ${REMOTE_IMAGE_ERROR_MESSAGES.worker_failed}`,
    );
    expect((caught as RemoteImageError).message).not.toContain("private.example");
    expect(electron.write).not.toHaveBeenCalled();
  });
});

it("rejects native audio source inventory at the generic core IPC boundary", async () => {
  vi.resetAllMocks();
  const sidecarInvoke = vi.fn();
  registerCoreCommandIpc({
    isDev: false, isTrustedIpcSender: () => true, sidecarInvoke, qrLoginInvoke: vi.fn(), onLogout: vi.fn(),
  });
  const invoke = electron.handle.mock.calls.find(([channel]) => channel === "core-invoke")![1];
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const result = await invoke({}, "get_native_screen_audio_candidates", { sessionId: "room-1" });
    expect(result).toMatchObject({ __coreInvokeError: true });
    expect(sidecarInvoke).not.toHaveBeenCalled();
  } finally { warn.mockRestore(); }
});

describe("QR ownership at the core IPC boundary", () => {
  const commands: QrLoginCommand[] = ["begin_qr_login", "qr_login_status", "list_qr_logins", "submit_qr_login_code", "cancel_qr_login", "release_qr_login", "continue_qr_login"];

  function fixture(isDev = false) {
    vi.resetAllMocks();
    const trusted = vi.fn(() => true);
    const sidecarInvoke = vi.fn();
    const qrLoginInvoke = vi.fn();
    registerCoreCommandIpc({ isDev, isTrustedIpcSender: trusted, sidecarInvoke, qrLoginInvoke, onLogout: vi.fn() });
    const invoke = electron.handle.mock.calls.find(([channel]) => channel === "core-invoke")![1];
    return { trusted, sidecarInvoke, qrLoginInvoke, invoke, event: {} as IpcMainInvokeEvent };
  }

  it.each(commands)("routes %s exclusively through native ownership", async (command) => {
    const f = fixture();
    const args = { attemptId: "fixture" };
    f.qrLoginInvoke.mockResolvedValue({ stage: "starting" });
    expect(await f.invoke(f.event, command, args)).toEqual({ stage: "starting" });
    expect(f.qrLoginInvoke).toHaveBeenCalledExactlyOnceWith(f.event, command, args);
    expect(f.sidecarInvoke).not.toHaveBeenCalled();
    f.trusted.mockReturnValue(false);
    await expect(f.invoke(f.event, command, args)).rejects.toThrow("untrusted");
    expect(f.qrLoginInvoke).toHaveBeenCalledOnce();
  });

  it.each([true, false])("redacts arbitrary malformed QR requests and errors in development=%s", async (isDev) => {
    const f = fixture(isDev);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    try {
      f.qrLoginInvoke.mockRejectedValue({ kind: "Other", message: "synthetic-private-payload", nested: "synthetic-private-payload" });
      for (const command of commands) {
        for (const args of ["synthetic-private-payload", { code: "synthetic-private-payload" }, { unexpected: "synthetic-private-payload" }]) {
          const result = await f.invoke(f.event, command, args);
          expect(result.__coreInvokeError).toBe(true);
          expect(JSON.stringify(result)).not.toContain("synthetic-private");
        }
      }
      expect(JSON.stringify([warn.mock.calls, debug.mock.calls])).not.toContain("synthetic-private");
      expect(f.sidecarInvoke).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); debug.mockRestore(); }
  });

  it("fails closed when an older native caller omits the ownership service", async () => {
    const f = fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    f.qrLoginInvoke.mockImplementation(() => { throw new TypeError("Missing native owner"); });
    try {
      expect(await f.invoke(f.event, "begin_qr_login", {})).toMatchObject({ __coreInvokeError: true });
      expect(f.sidecarInvoke).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });

  it.each([true, false])("redacts fetch_url_preview arguments and error messages in development=%s", async (isDev) => {
    const f = fixture(isDev);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    try {
      const secretUrl = "https://vimeo.com/76979871/secretunlistedhash99";
      f.sidecarInvoke.mockRejectedValue(new Error(`failed fetching ${secretUrl}`));
      const result = await f.invoke(f.event, "fetch_url_preview", { url: secretUrl });
      expect(result).toEqual({
        __coreInvokeError: true,
        message: "URL preview request could not be completed.",
      });
      expect(JSON.stringify(result)).not.toContain("secretunlistedhash99");
      expect(JSON.stringify([warn.mock.calls, debug.mock.calls])).not.toContain("secretunlistedhash99");
      expect(JSON.stringify([warn.mock.calls, debug.mock.calls])).not.toContain("vimeo.com");
      expect(warn).toHaveBeenCalledExactlyOnceWith("[core-invoke] fetch_url_preview failed");
    } finally {
      warn.mockRestore();
      debug.mockRestore();
    }
  });

  it("rejects removed generic request_openid_token at the core IPC boundary", async () => {
    const f = fixture(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await f.invoke(f.event, "request_openid_token", { clientId: "alice" });
      expect(result).toMatchObject({ __coreInvokeError: true });
      expect(f.sidecarInvoke).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("rejects removed fetch_authenticated_gif_search at the core IPC boundary", async () => {
    const f = fixture(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await f.invoke(f.event, "fetch_authenticated_gif_search", {
        clientId: "alice",
        expectedBaseUrl: "https://private-gif.example.org/v2",
        endpoint: { kind: "categories" },
      });
      expect(result).toMatchObject({ __coreInvokeError: true });
      expect(f.sidecarInvoke).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    [
      "fetch_gif_search",
      {
        clientId: "alice",
        expectedBaseUrl: "https://private-gif.example.org/secret-prefix",
        endpoint: { kind: "search", query: "sensitive-search-term", limit: 24, pos: "secret-cursor" },
      },
      "GIF search URL does not match saved settings.",
      ["private-gif.example.org", "secret-prefix", "sensitive-search-term", "secret-cursor"],
    ],
    [
      "set_gif_search_api_key",
      {
        clientId: "alice",
        expectedBaseUrl: "https://private-gif.example.org/secret-prefix",
        apiKey: "klipy-secret-api-key-12345",
      },
      "Invalid API key.",
      ["private-gif.example.org", "secret-prefix", "klipy-secret-api-key-12345"],
    ],
    [
      "clear_gif_search_api_key",
      {
        clientId: "alice-secret-client",
      },
      "Could not clear API key.",
      ["alice-secret-client"],
    ],
    [
      "set_gif_search_auth_mode",
      {
        clientId: "alice-secret-client",
        mode: "matrix_openid",
      },
      "Could not update GIF search authentication mode.",
      ["alice-secret-client"],
    ],
    [
      "get_gif_search_auth_status",
      {
        clientId: "alice-secret-client",
      },
      "Could not read GIF search auth status.",
      ["alice-secret-client"],
    ],
  ] as const)(
    "redacts %s args and raw errors in both dev and prod while preserving structured CommandError payloads",
    async (command, args, safeStructuredMessage, secrets) => {
      for (const isDev of [true, false]) {
        const f = fixture(isDev);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
        try {
          f.sidecarInvoke.mockRejectedValueOnce({
            kind: "InvalidArguments",
            code: null,
            matrixErrorCode: null,
            httpStatusCode: null,
            message: safeStructuredMessage,
          });
          const structured = await f.invoke(f.event, command, args);
          expect(structured).toMatchObject({
            __coreInvokeError: true,
            message: safeStructuredMessage,
            error: {
              kind: "InvalidArguments",
              message: safeStructuredMessage,
            },
          });

          f.sidecarInvoke.mockRejectedValueOnce(
            new Error(`raw failure leaking ${secrets.join(" ")}`),
          );
          const raw = await f.invoke(f.event, command, args);
          expect(raw).toEqual({
            __coreInvokeError: true,
            message: "GIF search request failed.",
          });

          const logged = JSON.stringify([warn.mock.calls, debug.mock.calls, raw]);
          for (const secret of secrets) {
            expect(logged).not.toContain(secret);
          }
          expect(debug).not.toHaveBeenCalled();
          expect(warn).toHaveBeenCalledWith(`[core-invoke] ${command} failed`);
        } finally {
          warn.mockRestore();
          debug.mockRestore();
        }
      }
    },
  );

  it("routes start_room_voice_screen_share through windowsScreenShareInvoke and treats cancel/stop cleanly in dev mode", async () => {
    vi.resetAllMocks();
    const sidecarInvoke = vi.fn();
    const windowsScreenShareInvoke = vi.fn();
    registerCoreCommandIpc({
      isDev: true,
      isTrustedIpcSender: () => true,
      sidecarInvoke,
      qrLoginInvoke: vi.fn(),
      windowsScreenShareInvoke,
      onLogout: vi.fn(),
    });
    const invoke = electron.handle.mock.calls.find(([channel]) => channel === "core-invoke")![1];
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const event = {} as IpcMainInvokeEvent;
      const args = { sessionId: "room-1", config: { source: null, audio_source_id: null } };
      windowsScreenShareInvoke.mockResolvedValueOnce(undefined);
      await invoke(event, "start_room_voice_screen_share", args);
      expect(windowsScreenShareInvoke).toHaveBeenCalledExactlyOnceWith(event, args);
      expect(sidecarInvoke).not.toHaveBeenCalled();

      for (const message of ["Screen selection was cancelled.", "Screen sharing was stopped."]) {
        windowsScreenShareInvoke.mockRejectedValueOnce(new Error(message));
        const payload = await invoke(event, "start_room_voice_screen_share", args);
        expect(payload).toEqual({ __coreInvokeError: true, message });
      }
      expect(warn).not.toHaveBeenCalled();
    } finally {
      debug.mockRestore();
      warn.mockRestore();
    }
  });

  it.each([true, false])("silences warnings for expected structured get_user_profile federation errors in dev=%s while preserving structured payloads", async (isDev) => {
    const f = fixture(isDev);
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const expectedError = {
        kind: "MatrixApi",
        code: null,
        matrixErrorCode: "M_UNKNOWN",
        httpStatusCode: 502,
        message: "Failed to load user profile",
      };
      f.sidecarInvoke.mockRejectedValueOnce(expectedError);
      const result = await f.invoke(f.event, "get_user_profile", {
        clientId: "alice@home.org",
        userId: "@bob:dead.example",
      });
      expect(result).toEqual({
        __coreInvokeError: true,
        error: expectedError,
        message: "Failed to load user profile",
      });
      expect(warn).not.toHaveBeenCalled();
      if (isDev) {
        expect(debug).toHaveBeenCalledTimes(1);
      } else {
        expect(debug).not.toHaveBeenCalled();
      }

      // Unexpected structured errors (e.g. HTTP 500 or ClientNotFound) still log console.warn.
      const unexpectedError = {
        kind: "ClientNotFound",
        code: null,
        matrixErrorCode: null,
        httpStatusCode: null,
        message: "Failed to load user profile",
      };
      f.sidecarInvoke.mockRejectedValueOnce(unexpectedError);
      const unexpectedResult = await f.invoke(f.event, "get_user_profile", {
        clientId: "missing",
        userId: "@bob:dead.example",
      });
      expect(unexpectedResult).toEqual({
        __coreInvokeError: true,
        error: unexpectedError,
        message: "Failed to load user profile",
      });
      expect(warn).toHaveBeenCalledTimes(1);

      // Unstructured errors still warn (and throw in dev).
      f.sidecarInvoke.mockRejectedValueOnce(new Error("boom"));
      if (isDev) {
        await expect(
          f.invoke(f.event, "get_user_profile", { clientId: "alice@home.org", userId: "@bob:dead.example" }),
        ).rejects.toThrow("boom");
      } else {
        const rawResult = await f.invoke(f.event, "get_user_profile", {
          clientId: "alice@home.org",
          userId: "@bob:dead.example",
        });
        expect(rawResult).toEqual({ __coreInvokeError: true, message: "boom" });
      }
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      debug.mockRestore();
      warn.mockRestore();
    }
  });
});
