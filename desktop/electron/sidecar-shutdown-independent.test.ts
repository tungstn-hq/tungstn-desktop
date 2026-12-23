import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("child_process", () => ({ spawn: mocks.spawn }));
import { SidecarService } from "./sidecar-service";
const REPORT = { type: "shutdown", version: 1, qr_drain_complete: true, remote_cleanup_failed: false, local_cleanup_pending: false };
function fixture(review: () => Promise<void> = async () => {}) {
 const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
 mocks.spawn.mockReturnValue(child);
 const onStopped = vi.fn(review);
 const service = new SidecarService({ getSidecarPath: () => "core", getWatchPath: () => "core", isDev: false, onCoreEvent: vi.fn(), onRestart: vi.fn(), onStopped });
 service.start(); return { child, service, onStopped };
}
afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });
it("quit after unexpected exit waits exact child close and reviews unknown cleanup", async () => {
 vi.useFakeTimers(); const f = fixture();
 f.child.emit("exit", 1, null);
 let done = false; const stop = f.service.dispose().then(() => { done = true; });
 await Promise.resolve(); await Promise.resolve();
 expect(done, "dispose must wait exact child close").toBe(false);
 f.child.emit("close", 1, null); await stop;
 expect(f.onStopped).toHaveBeenCalledWith({ report: null, forced: false }, "quit");
});
it("unexpected exit cannot start replacement before close and unknown cleanup review", async () => {
 vi.useFakeTimers();
 let reviewed!: () => void;
 const pendingReview = new Promise<void>((resolve) => { reviewed = resolve; });
 const f = fixture(() => pendingReview);
 f.child.emit("exit", 1, null);
 await vi.advanceTimersByTimeAsync(501);
 expect(mocks.spawn, "replacement must await close and cleanup review").toHaveBeenCalledTimes(1);
 f.child.emit("close", 1, null); await vi.advanceTimersByTimeAsync(1000);
 expect(f.onStopped).toHaveBeenCalledWith({ report: null, forced: false }, "restart");
 expect(mocks.spawn, "close alone cannot bypass review").toHaveBeenCalledTimes(1);
 reviewed(); await vi.advanceTimersByTimeAsync(501);
 expect(mocks.spawn).toHaveBeenCalledTimes(2);
});
it("abnormal close rejects a clean report", async () => {
 const f = fixture(); const stop = f.service.dispose();
 f.child.stdout.write(JSON.stringify(REPORT) + "\n"); f.child.emit("close", 1, null); await stop;
 expect(f.onStopped).toHaveBeenCalledWith({ report: null, forced: false }, "quit");
});
