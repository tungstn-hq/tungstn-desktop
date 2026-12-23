import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SidecarStopResult } from "./sidecar-shutdown";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("child_process", () => ({ spawn: mocks.spawn }));
import { SidecarService } from "./sidecar-service";

const REPORT = { type: "shutdown", version: 1, qr_drain_complete: true, remote_cleanup_failed: false, local_cleanup_pending: false };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function child() {
  return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(() => true) });
}
function fixture(options: Partial<ConstructorParameters<typeof SidecarService>[0]> = {}) {
  const process = child();
  mocks.spawn.mockReturnValue(process);
  const onStopped = vi.fn(async (_result: SidecarStopResult) => {});
  const service = new SidecarService({
    getSidecarPath: () => "core", getWatchPath: () => "core", isDev: false,
    onCoreEvent: vi.fn(), onRestart: vi.fn(), onStopped, ...options,
  });
  service.start();
  const report = (value: unknown = REPORT) => process.stdout.write(`${JSON.stringify(value)}\n`);
  const close = () => process.emit("close", 0, null);
  return { process, onStopped, service, report, close };
}

afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); vi.useRealTimers(); });

describe("cooperative sidecar shutdown", () => {
  it("withdraws admission and pending requests, and never kills on elapsed time or dialog failure", async () => {
    vi.useFakeTimers();
    const onStopping = vi.fn();
    const onStopDelay = vi.fn(async () => { throw new Error("dialog unavailable"); });
    const f = fixture({ onStopDelay, onStopping });
    const pending = expect(f.service.invoke("list_qr_logins", {})).rejects.toBe("Sidecar stopping");
    const stop = f.service.dispose();
    expect(f.service.dispose()).toBe(stop);
    await pending;
    expect(onStopping).toHaveBeenCalledOnce();
    expect(f.process.stdin.writableEnded).toBe(true);
    await expect(f.service.invoke("begin_qr_login", {})).rejects.toThrow("not running");
    f.service.start();
    await vi.advanceTimersByTimeAsync(12_000);
    expect(f.process.kill).not.toHaveBeenCalled();
    expect(mocks.spawn).toHaveBeenCalledOnce();
    f.report(); f.close(); await stop;
  });

  it("reads a split receipt after exit and waits for close and explicit review", async () => {
    const reviewed = deferred<void>();
    const f = fixture({ onStopped: vi.fn(() => reviewed.promise) });
    const stop = f.service.dispose();
    const line = JSON.stringify({ ...REPORT, remote_cleanup_failed: true });
    f.process.emit("exit", 0, null);
    f.process.stdout.write(line.slice(0, 25));
    f.process.stdout.write(`${line.slice(25)}\n`);
    let done = false;
    void stop.then(() => { done = true; });
    await Promise.resolve(); expect(done).toBe(false);
    f.close();
    await Promise.resolve(); expect(done).toBe(false);
    reviewed.resolve(); await stop;
  });

  it.each([
    [],
    [{ ...REPORT, version: 2 }],
    [{ type: "shutdown", version: 1 }],
    [{ ...REPORT, local_cleanup_pending: "false" }],
    [REPORT, REPORT],
    [REPORT, { ...REPORT, version: 2 }, REPORT],
  ])("does not trust absent, malformed, or duplicate receipts: %j", async (...values) => {
    const f = fixture();
    const stop = f.service.dispose();
    for (const value of values) f.report(value);
    f.close(); await stop;
    expect(f.onStopped).toHaveBeenCalledWith({ report: null, forced: false }, "quit");
  });

  it("does not trust a valid receipt followed by truncated protocol output", async () => {
    const f = fixture(); const stop = f.service.dispose();
    f.report(); f.process.stdout.write('{"type":"shutdown"'); f.close(); await stop;
    expect(f.onStopped).toHaveBeenCalledWith({ report: null, forced: false }, "quit");
  });

  it("preserves remote and local cleanup failures separately", async () => {
    const f = fixture(); const stop = f.service.dispose();
    f.report({ ...REPORT, remote_cleanup_failed: true, local_cleanup_pending: true }); f.close(); await stop;
    expect(f.onStopped).toHaveBeenCalledWith({ report: { version: 1, qr_drain_complete: true, remote_cleanup_failed: true, local_cleanup_pending: true }, forced: false }, "quit");
  });

  it("aborts a delayed prompt when the child closes and ignores late force decisions", async () => {
    vi.useFakeTimers();
    const decision = deferred<"force">();
    let signal!: AbortSignal;
    const f = fixture({ onStopDelay: vi.fn(async (_reason, value) => { signal = value; return decision.promise; }) });
    const stop = f.service.dispose();
    await vi.advanceTimersByTimeAsync(3_000);
    f.report(); f.close(); await stop;
    expect(signal.aborted).toBe(true);
    decision.resolve("force"); await Promise.resolve();
    expect(f.process.kill).not.toHaveBeenCalled();
  });

  it("force-stops only after an explicit decision and reports cleanup as unknown", async () => {
    vi.useFakeTimers();
    const f = fixture({ onStopDelay: vi.fn(async () => "force" as const) });
    const stop = f.service.dispose();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(f.process.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.process.kill).toHaveBeenCalledWith("SIGKILL");
    f.report(); f.process.emit("close", null, "SIGKILL"); await stop;
    expect(f.onStopped).toHaveBeenCalledWith({ report: null, forced: true }, "quit");
  });

  it("retains review after a callback fails and retries it on another quit", async () => {
    const reviewed = deferred<void>();
    const onStopped = vi.fn().mockRejectedValueOnce(new Error("dialog failed")).mockReturnValue(reviewed.promise);
    const f = fixture({ onStopped });
    const stop = expect(f.service.dispose()).rejects.toThrow("dialog failed");
    f.report({ ...REPORT, remote_cleanup_failed: true }); f.close(); await stop;
    const retry = f.service.dispose();
    expect(f.service.dispose()).toBe(retry);
    reviewed.resolve(); await retry;
    expect(onStopped).toHaveBeenCalledTimes(2);
    expect(onStopped.mock.calls[1][0].report.remote_cleanup_failed).toBe(true);
  });

  it.each([false, true])("waits for review before replacement and respects quit during restart (%s)", async (quit) => {
    vi.useFakeTimers();
    let changed!: (curr: fs.Stats, prev: fs.Stats) => void;
    vi.spyOn(fs, "watchFile").mockImplementation((...args) => { changed = args.at(-1) as typeof changed; return {} as fs.StatWatcher; });
    vi.spyOn(fs, "unwatchFile").mockImplementation(() => {});
    const reviewed = deferred<void>();
    const onStopped = vi.fn(() => reviewed.promise);
    const onRestart = vi.fn();
    const f = fixture({ isDev: true, onStopped, onRestart });
    f.service.watchBinary();
    changed({ mtime: new Date(2) } as fs.Stats, { mtime: new Date(1) } as fs.Stats);
    await vi.advanceTimersByTimeAsync(750);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.process.kill).not.toHaveBeenCalled();
    f.report(); f.close(); await vi.advanceTimersByTimeAsync(0);
    expect(mocks.spawn).toHaveBeenCalledOnce();
    let stop: Promise<void> | undefined;
    if (quit) stop = f.service.dispose();
    const replacement = child(); mocks.spawn.mockReturnValue(replacement);
    reviewed.resolve(); await stop; await vi.advanceTimersByTimeAsync(0);
    expect(mocks.spawn).toHaveBeenCalledTimes(quit ? 1 : 2);
    expect(onRestart).toHaveBeenCalledTimes(quit ? 0 : 1);
    const dispose = f.service.dispose(); replacement.emit("close", 0, null); await dispose;
  });
});
