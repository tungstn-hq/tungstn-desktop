import { EventEmitter } from "events";
import { PassThrough } from "stream";
import fs from "fs";
import { afterEach, describe, expect, it, vi } from "vitest";

const childProcessMocks = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock("child_process", () => ({
  spawn: childProcessMocks.spawn,
}));

import { createLinuxSidecarAudioEnvironment } from "./linux-audio-env";
import { SidecarService, buildSidecarEnvironment } from "./sidecar-service";

function fakeChildProcess() {
  const child = new EventEmitter() as EventEmitter & {
    kill: ReturnType<typeof vi.fn>;
    stdin: PassThrough;
    stdout: PassThrough;
  };
  child.kill = vi.fn(() => true);
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  return child;
}

describe("SidecarService", () => {
  it("preserves UTF-8 split across stdout reads in events and responses", async () => {
    const child = fakeChildProcess();
    childProcessMocks.spawn.mockReturnValue(child);
    const onCoreEvent = vi.fn();
    const service = new SidecarService({
      getSidecarPath: () => "tungstn-node",
      getWatchPath: () => "tungstn-node",
      isDev: false,
      onCoreEvent,
      onRestart: vi.fn(),
    });
    service.start();
    const pending = service.invoke("get_rooms", {});
    const { id } = JSON.parse(child.stdin.read().toString());
    const body = "hello 😀 世界";
    const event = Buffer.from(JSON.stringify({ type: "event", payload: { body } }) + "\n");
    const response = Buffer.from(JSON.stringify({ type: "response", id, ok: body }) + "\n");
    const eventCut = event.indexOf("😀") + 1;
    const responseCut = response.indexOf("界") + 2;

    child.stdout.write(event.subarray(0, eventCut));
    child.stdout.write(Buffer.concat([event.subarray(eventCut), response.subarray(0, responseCut)]));
    child.stdout.write(response.subarray(responseCut));
    const result = await pending;
    const stopped = service.dispose();
    child.emit("close", 0, null);
    await stopped;

    expect(onCoreEvent.mock.calls).toEqual([[{ body }]]);
    expect(result).toBe(body);
  });

  it("cancels only the matching attachment request and keeps other requests alive", async () => {
    const child = fakeChildProcess();
    childProcessMocks.spawn.mockReturnValue(child);
    const service = new SidecarService({
      getSidecarPath: () => "tungstn-node",
      getWatchPath: () => "tungstn-node",
      isDev: false,
      onCoreEvent: vi.fn(),
      onRestart: vi.fn(),
    });
    service.start();
    const failed = service.invoke("upload_attachment_file", { uploadId: "removed" }).catch((error: unknown) => error);
    const request = JSON.parse(child.stdin.read().toString());
    const otherResult = service.invoke("upload_attachment", { uploadId: "kept" });
    const otherRequest = JSON.parse(child.stdin.read().toString());
    service.cancelAttachmentUpload("unrelated");
    expect(child.stdin.read()).toBeNull();
    service.cancelAttachmentUpload("removed");
    expect(JSON.parse(child.stdin.read().toString())).toEqual({ cancel_upload: request.id });
    expect(await failed).toMatchObject({ code: "ImagePreparationCancelled" });
    const prepFailed = service.invoke("prepare_attachment_file", { uploadId: "prep-1" }).catch((error: unknown) => error);
    const prepRequest = JSON.parse(child.stdin.read().toString());
    service.cancelAttachmentUpload("prep-1");
    expect(JSON.parse(child.stdin.read().toString())).toEqual({ cancel_upload: prepRequest.id });
    expect(await prepFailed).toMatchObject({ code: "ImagePreparationCancelled" });
    child.stdout.write(`${JSON.stringify({ id: otherRequest.id, type: "response", ok: "uploaded" })}\n`);
    expect(await otherResult).toBe("uploaded");
    service.setQuitting();
    service.dispose();
    expect(child.stdin.writableEnded).toBe(true);
    expect(child.kill).not.toHaveBeenCalled();
    child.emit("close");
  });

  it("rejects pending requests and retires a sidecar that exceeds the stdout frame budget", async () => {
    const child = fakeChildProcess();
    childProcessMocks.spawn.mockReturnValue(child);
    const service = new SidecarService({
      getSidecarPath: () => "tungstn-node", getWatchPath: () => "tungstn-node",
      isDev: false, onCoreEvent: vi.fn(), onRestart: vi.fn(),
    });
    service.start();
    const pending = service.invoke("get_rooms", {});
    const chunk = "a".repeat(1024 * 1024);
    for (let i = 0; i < 96; i++) child.stdout.emit("data", chunk);
    expect(child.kill).not.toHaveBeenCalled();
    child.stdout.emit("data", "a");
    expect(child.kill).toHaveBeenCalledOnce();
    await expect(pending).rejects.toBe("Sidecar response exceeds size limit");
    service.setQuitting();
    const stopped = service.dispose();
    child.emit("close", 0, null);
    await stopped;
  });

  it("does not log secrets from a truncated authorization response", () => {
    const child = fakeChildProcess();
    childProcessMocks.spawn.mockReturnValue(child);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const service = new SidecarService({
      getSidecarPath: () => "tungstn-node", getWatchPath: () => "tungstn-node",
      isDev: false, onCoreEvent: vi.fn(), onRestart: vi.fn(),
    });
    service.start();
    const broken = '{"ok":{"authorization_url":"https://issuer.example/?state=synthetic-private-state';
    child.stdout.write(`${broken}\n`);
    expect(warning).toHaveBeenCalledWith("[sidecar] Unparseable response", { length: broken.length });
    expect(JSON.stringify(warning.mock.calls)).not.toContain("synthetic-private");
    service.setQuitting();
    service.dispose();
    child.emit("close");
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("waits for the retiring core to close and ignores its late events and exits", async () => {
    vi.useFakeTimers();
    let changed!: (current: fs.Stats, previous: fs.Stats) => void;
    vi.spyOn(fs, "watchFile").mockImplementation((...args) => {
      changed = args.at(-1) as typeof changed;
      return {} as fs.StatWatcher;
    });
    vi.spyOn(fs, "unwatchFile").mockImplementation(() => {});
    const old = fakeChildProcess();
    const current = fakeChildProcess();
    childProcessMocks.spawn.mockReturnValueOnce(old).mockReturnValue(current);
    const onCoreEvent = vi.fn();
    const onRestart = vi.fn();
    const service = new SidecarService({
      getSidecarPath: () => "tungstn-node", getWatchPath: () => "tungstn-node",
      isDev: true, onCoreEvent, onRestart,
    });
    service.start();
    service.watchBinary();
    changed({ mtime: new Date(2) } as fs.Stats, { mtime: new Date(1) } as fs.Stats);
    await vi.advanceTimersByTimeAsync(1_100);
    expect(old.stdin.writableEnded).toBe(true);
    expect(childProcessMocks.spawn).toHaveBeenCalledTimes(1);
    old.stdout.write(`${JSON.stringify({ type: "event", payload: "retired error" })}\n`);
    expect(onCoreEvent).not.toHaveBeenCalled();
    old.emit("exit", 0, null);
    old.emit("close");
    await vi.advanceTimersByTimeAsync(0);
    expect(childProcessMocks.spawn).toHaveBeenCalledTimes(2);
    expect(onRestart).toHaveBeenCalledOnce();

    const pending = service.invoke("get_rooms", {});
    const request = JSON.parse(current.stdin.read().toString());
    old.emit("exit", 0, null);
    old.stdout.write(`${JSON.stringify({ type: "event", payload: "late retired update" })}\n`);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(childProcessMocks.spawn).toHaveBeenCalledTimes(2);
    current.stdout.write(`${JSON.stringify({ type: "response", id: request.id, ok: [] })}\n`);
    expect(await pending).toEqual([]);
    expect(onCoreEvent).not.toHaveBeenCalled();
    service.dispose();
    current.emit("close");
  });

  it("forwards a native command request once through the core event route", () => {
    const child = fakeChildProcess();
    childProcessMocks.spawn.mockReturnValue(child);
    const onCoreEvent = vi.fn();
    const service = new SidecarService({
      getSidecarPath: () => "tungstn-node",
      getWatchPath: () => "tungstn-node",
      isDev: false,
      onCoreEvent,
      onRestart: vi.fn(),
    });
    const commandRequested = {
      domain: "CommandRequested",
      payload: {
        command_id: "voice.toggleMute",
        action: "pressed",
      },
    };

    service.start();
    child.stdout.write(
      `${JSON.stringify({ type: "event", payload: commandRequested })}\n`,
    );

    expect(onCoreEvent).toHaveBeenCalledOnce();
    expect(onCoreEvent).toHaveBeenCalledWith(commandRequested);

    service.setQuitting();
    service.dispose();
    child.emit("close");
  });

  it("starts only one core and cancels crash recovery when disposed", async () => {
    vi.useFakeTimers();
    const child = Object.assign(fakeChildProcess(), { pid: 901 });
    const onPidChanged = vi.fn();
    childProcessMocks.spawn.mockReturnValue(child);
    const service = new SidecarService({
      getSidecarPath: () => "tungstn-node", getWatchPath: () => "tungstn-node",
      isDev: false, onCoreEvent: vi.fn(), onRestart: vi.fn(), onPidChanged,
    });
    service.start();
    service.start();
    expect(onPidChanged.mock.calls).toEqual([[901]]);
    expect(childProcessMocks.spawn).toHaveBeenCalledOnce();
    child.emit("exit", 1, null);
    expect(onPidChanged.mock.calls).toEqual([[901], [0]]);
    const stopped = service.dispose();
    child.emit("close", 1, null);
    await stopped;
    await vi.advanceTimersByTimeAsync(10_000);
    service.start();
    expect(childProcessMocks.spawn).toHaveBeenCalledOnce();
  });

  it("captures split startup error envelopes after exit, suppresses auto-restart, and allows explicit retry", async () => {
    vi.useFakeTimers();
    const first = fakeChildProcess();
    const second = fakeChildProcess();
    childProcessMocks.spawn.mockReturnValueOnce(first).mockReturnValueOnce(second);
    const service = new SidecarService({
      getSidecarPath: () => "tungstn-node",
      getWatchPath: () => "tungstn-node",
      isDev: false,
      onCoreEvent: vi.fn(),
      onRestart: vi.fn(),
    });
    service.start();
    const pending = expect(service.invoke("is_logged_in", {})).rejects.toBe("Sidecar stopping");
    const frame = JSON.stringify({
      type: "startup_error",
      version: 1,
      code: "database_readonly",
      sqlite_code: 776,
    });
    first.emit("exit", 1, null);
    await pending;
    const waiting = service.waitForStartupFailure();
    first.stdout.write(frame.slice(0, 20));
    first.stdout.write(`${frame.slice(20)}\n`);
    first.emit("close", 1, null);
    const failure = await waiting;
    expect(failure).toEqual({
      report: { version: 1, code: "database_readonly", sqlite_code: 776 },
      exitCode: 1,
      signal: null,
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(childProcessMocks.spawn).toHaveBeenCalledTimes(1);

    service.start();
    expect(childProcessMocks.spawn).toHaveBeenCalledTimes(2);
    expect(await service.waitForStartupFailure()).toBeNull();
    const stopped = service.dispose();
    second.emit("close", 0, null);
    await stopped;
  });

  it("ignores duplicate or truncated startup error envelopes", async () => {
    const child = fakeChildProcess();
    childProcessMocks.spawn.mockReturnValue(child);
    const service = new SidecarService({
      getSidecarPath: () => "tungstn-node",
      getWatchPath: () => "tungstn-node",
      isDev: false,
      onCoreEvent: vi.fn(),
      onRestart: vi.fn(),
    });
    service.start();
    child.stdout.write(`${JSON.stringify({ type: "startup_error", version: 1, code: "profile_locked" })}\n`);
    child.stdout.write('{"type":"startup_error"');
    child.emit("exit", 1, null);
    const waiting = service.waitForStartupFailure();
    child.emit("close", 1, null);
    expect(await waiting).toEqual({
      report: null,
      exitCode: 1,
      signal: null,
    });
  });

  it("captures ENOENT startup failure and suppresses auto-restart when bootstrap write closes stdin synchronously", async () => {
    vi.useFakeTimers();
    const first = fakeChildProcess();
    const second = fakeChildProcess();
    // Simulate Node's ENOENT spawn behavior where writing the bootstrap frame
    // flips child.stdin.writable to false synchronously before error/close fire.
    const origWrite = first.stdin.write.bind(first.stdin);
    first.stdin.write = ((chunk: unknown, cb?: unknown) => {
      const result = origWrite(chunk as string, cb as (() => void) | undefined);
      first.stdin.destroy();
      return result;
    }) as typeof first.stdin.write;
    childProcessMocks.spawn.mockReturnValueOnce(first).mockReturnValueOnce(second);

    const service = new SidecarService({
      getSidecarPath: () => "/nonexistent/tungstn-node",
      getWatchPath: () => "/nonexistent/tungstn-node",
      getBootstrapFrame: () => Buffer.alloc(16),
      isDev: false,
      onCoreEvent: vi.fn(),
      onRestart: vi.fn(),
    });
    service.start();
    await expect(service.invoke("is_logged_in", {})).rejects.toThrow("Sidecar not running");

    const waiting = service.waitForStartupFailure();
    const enoent = Object.assign(new Error("spawn /nonexistent/tungstn-node ENOENT"), { code: "ENOENT" });
    first.emit("error", enoent);
    first.emit("close", -2, null);

    expect(await waiting).toEqual({
      report: null,
      exitCode: -2,
      signal: null,
      spawnErrorCode: "ENOENT",
    });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(childProcessMocks.spawn).toHaveBeenCalledTimes(1);

    service.start();
    expect(childProcessMocks.spawn).toHaveBeenCalledTimes(2);
    const stopped = service.dispose();
    second.emit("close", 0, null);
    await stopped;
  });

  it("scrubs ambient TUNGSTN_* and production RUST_LOG env vars while preserving authoritative overrides", () => {
    const parentEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      HOME: "/home/alice",
      TUNGSTN_ENCODED_VIDEO_BRIDGE_ADDRESS: "192.0.2.1:9999",
      tungstn_presentation_socket: "/tmp/evil.sock",
      TUNGSTN_IMAGE_TOOLS_DIR: "/tmp/evil-tools",
      TUNGSTN_DESKTOP_ACCOUNT_STORAGE: "/tmp/evil-storage",
      TUNGSTN_VAAPI_VPP: "1",
      TUNGSTN_MACOS_ENCODER: "videotoolbox",
      RUST_LOG: "trace",
      rust_log: "debug",
    };
    const overrides: NodeJS.ProcessEnv = {
      TUNGSTN_DESKTOP_ACCOUNT_STORAGE: "/home/alice/.config/tungstn/account-storage",
      TUNGSTN_ENCODED_VIDEO_BRIDGE_ADDRESS: "127.0.0.1:41234",
    };

    const prodEnv = buildSidecarEnvironment(parentEnv, overrides, false);
    expect(prodEnv.PATH).toBe("/usr/bin");
    expect(prodEnv.HOME).toBe("/home/alice");
    expect(prodEnv.TUNGSTN_DESKTOP_ACCOUNT_STORAGE).toBe("/home/alice/.config/tungstn/account-storage");
    expect(prodEnv.TUNGSTN_ENCODED_VIDEO_BRIDGE_ADDRESS).toBe("127.0.0.1:41234");
    expect(prodEnv.tungstn_presentation_socket).toBeUndefined();
    expect(prodEnv.TUNGSTN_IMAGE_TOOLS_DIR).toBeUndefined();
    expect(prodEnv.TUNGSTN_VAAPI_VPP).toBeUndefined();
    expect(prodEnv.TUNGSTN_MACOS_ENCODER).toBeUndefined();
    expect(prodEnv.RUST_LOG).toBeUndefined();
    expect(prodEnv.rust_log).toBeUndefined();

    const devEnv = buildSidecarEnvironment(parentEnv, overrides, true);
    expect(devEnv.RUST_LOG).toBe("trace");
    expect(devEnv.TUNGSTN_VAAPI_VPP).toBe("1");
    expect(devEnv.TUNGSTN_MACOS_ENCODER).toBe("videotoolbox");
    expect(devEnv.tungstn_presentation_socket).toBeUndefined();
    expect(devEnv.TUNGSTN_IMAGE_TOOLS_DIR).toBeUndefined();
    expect(devEnv.TUNGSTN_ENCODED_VIDEO_BRIDGE_ADDRESS).toBe("127.0.0.1:41234");
  });

  it("scrubs ambient TUNGSTN_AUDIO_* env vars in dev and prod and applies authoritative overrides", () => {
    const parentEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      PULSE_PROP_OVERRIDE: 'filter.want="echo-cancel" application.name="Spoofed" tungstn.instance_id="ambient-id"',
      TUNGSTN_AUDIO_HOST_PID: "99999",
      TUNGSTN_AUDIO_INSTANCE_ID: "ambient-instance-id",
      tungstn_audio_host_pid: "88888",
      tungstn_audio_instance_id: "ambient-lower-id",
    };

    for (const isDev of [false, true]) {
      const scrubbedOnly = buildSidecarEnvironment(parentEnv, undefined, isDev);
      expect(scrubbedOnly.TUNGSTN_AUDIO_HOST_PID).toBeUndefined();
      expect(scrubbedOnly.TUNGSTN_AUDIO_INSTANCE_ID).toBeUndefined();
      expect(scrubbedOnly.tungstn_audio_host_pid).toBeUndefined();
      expect(scrubbedOnly.tungstn_audio_instance_id).toBeUndefined();

      const overrides = createLinuxSidecarAudioEnvironment({
        platform: "linux",
        hostPid: 4242,
        instanceId: "0123456789abcdef0123456789abcdef",
        existingPulsePropOverride: parentEnv.PULSE_PROP_OVERRIDE,
      });
      const env = buildSidecarEnvironment(parentEnv, overrides, isDev);
      expect(env.TUNGSTN_AUDIO_HOST_PID).toBe("4242");
      expect(env.TUNGSTN_AUDIO_INSTANCE_ID).toBe("0123456789abcdef0123456789abcdef");
      expect(env.tungstn_audio_host_pid).toBeUndefined();
      expect(env.tungstn_audio_instance_id).toBeUndefined();
      expect(env.PULSE_PROP_OVERRIDE).toBe(
        'filter.want="echo-cancel" application.name="Tungstn" application.id="chat.tungstn" media.role="Communication" tungstn.instance_id="0123456789abcdef0123456789abcdef"',
      );
    }

    expect(parentEnv.TUNGSTN_AUDIO_HOST_PID).toBe("99999");
    expect(parentEnv.TUNGSTN_AUDIO_INSTANCE_ID).toBe("ambient-instance-id");
  });

  it("dispatches media range and resumable download private sidecar commands", async () => {
    const child = fakeChildProcess();
    childProcessMocks.spawn.mockReturnValue(child);
    const service = new SidecarService({
      getSidecarPath: () => "tungstn-node",
      getWatchPath: () => "tungstn-node",
      isDev: false,
      onCoreEvent: vi.fn(),
      onRestart: vi.fn(),
    });
    service.start();

    const commands = [
      {
        command: "fetch_media_range" as const,
        args: { clientId: "alice", url: "mxc://example.org/video", start: 0, maxBytes: 2048, headOnly: false },
        ok: {
          status: 206,
          data: "AAAA",
          mimeType: "video/mp4",
          start: 0,
          end: 2,
          totalSize: 1000,
          etag: '"v1"',
          lastModified: null,
          rangeUnsupported: false,
        },
      },
      {
        command: "list_resumable_media_downloads" as const,
        args: { clientId: "alice" },
        ok: [{ resumeKey: "a".repeat(64), bytesReceived: 512, totalBytes: 1024, updatedAtMs: 12345 }],
      },
      {
        command: "discard_resumable_media_download" as const,
        args: { clientId: "alice", resumeKey: "a".repeat(64) },
        ok: { removed: true },
      },
      {
        command: "purge_account_download_partials" as const,
        args: { clientId: "alice" },
        ok: { removedCount: 2 },
      },
    ];

    for (const entry of commands) {
      const pending = service.invoke(entry.command, entry.args);
      const sent = JSON.parse(child.stdin.read().toString());
      expect(sent.command).toBe(entry.command);
      expect(sent.args).toEqual(entry.args);
      child.stdout.write(`${JSON.stringify({ type: "response", id: sent.id, ok: entry.ok })}\n`);
      expect(await pending).toEqual(entry.ok);
    }

    const stopped = service.dispose();
    child.emit("close", 0, null);
    await stopped;
  });
});
