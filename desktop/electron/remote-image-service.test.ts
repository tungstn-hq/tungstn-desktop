import { EventEmitter } from "node:events";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UtilityProcess } from "electron";

interface MockWorker extends EventEmitter {
  kill: ReturnType<typeof vi.fn>;
  postMessage: ReturnType<typeof vi.fn>;
}

const mocks = vi.hoisted(() => ({
  fork: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { isPackaged: false },
  utilityProcess: { fork: mocks.fork },
}));

import { imageWorkerEnv } from "./image-worker-env";
import {
  isRemoteImageError,
  MAX_CLIPBOARD_IMAGE_BYTES,
  REMOTE_IMAGE_ERROR_MESSAGES,
  type RemoteImageError,
} from "./remote-image-contract";
import {
  REMOTE_IMAGE_LARGE_LANE_THRESHOLD_BYTES,
  runRemoteImage,
} from "./remote-image-service";

function createMockWorker(): MockWorker {
  return Object.assign(new EventEmitter(), {
    kill: vi.fn(),
    postMessage: vi.fn(),
  });
}

describe("runRemoteImage", () => {
  beforeEach(() => {
    mocks.fork.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("forks remote-image-worker with isolated env and returns processed results", async () => {
    const worker = createMockWorker();
    mocks.fork.mockReturnValue(worker as unknown as UtilityProcess);

    const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    const pending = runRemoteImage({ kind: "animated" }, payload);

    await vi.waitFor(() => {
      expect(mocks.fork).toHaveBeenCalledTimes(1);
    });
    expect(mocks.fork).toHaveBeenCalledWith(
      path.join(__dirname, "remote-image-worker.js"),
      [],
      {
        serviceName: "Tungstn Remote Image Processor",
        stdio: "ignore",
        env: imageWorkerEnv({
          isPackaged: false,
          electronDir: __dirname,
          resourcesPath: process.resourcesPath,
        }),
      },
    );

    worker.emit("spawn");
    expect(worker.postMessage).toHaveBeenCalledWith({
      job: { kind: "animated" },
      bytes: payload,
    });
    worker.emit("message", { ok: true, result: true });

    await expect(pending).resolves.toBe(true);
    expect(worker.kill).toHaveBeenCalledTimes(1);
  });

  it("rejects empty inputs without forking a worker", async () => {
    let caught: unknown;
    try {
      await runRemoteImage({ kind: "url-preview-thumbnail" }, Buffer.alloc(0));
    } catch (error) {
      caught = error;
    }
    expect(isRemoteImageError(caught)).toBe(true);
    expect((caught as RemoteImageError).code).toBe("input_too_large");
    expect((caught as RemoteImageError).message).toBe("Image exceeds byte limit");
    expect(mocks.fork).not.toHaveBeenCalled();
  });

  it("propagates typed worker error codes with main-owned sanitized messages", async () => {
    const worker = createMockWorker();
    mocks.fork.mockReturnValue(worker as unknown as UtilityProcess);

    const pending = runRemoteImage({ kind: "clipboard" }, Buffer.from([1, 2, 3, 4]));
    await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalledTimes(1));

    worker.emit("message", {
      ok: false,
      code: "clipboard_png_too_large",
      message: "file:///home/secret/leaked.png",
    });

    let caught: unknown;
    try {
      await pending;
    } catch (error) {
      caught = error;
    }
    expect(isRemoteImageError(caught)).toBe(true);
    expect((caught as RemoteImageError).code).toBe("clipboard_png_too_large");
    expect((caught as RemoteImageError).message).toBe(
      REMOTE_IMAGE_ERROR_MESSAGES.clipboard_png_too_large,
    );
    expect((caught as RemoteImageError).message).not.toContain("leaked.png");
    expect(worker.kill).toHaveBeenCalledTimes(1);
  });

  it("maps legacy { ok: false } or unknown worker error codes to worker_failed", async () => {
    const workerA = createMockWorker();
    const workerB = createMockWorker();
    mocks.fork
      .mockReturnValueOnce(workerA as unknown as UtilityProcess)
      .mockReturnValueOnce(workerB as unknown as UtilityProcess);

    const pendingA = runRemoteImage({ kind: "clipboard" }, Buffer.from([1, 2, 3]));
    await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalledTimes(1));
    workerA.emit("message", { ok: false });

    let errA: unknown;
    try {
      await pendingA;
    } catch (error) {
      errA = error;
    }
    expect(isRemoteImageError(errA)).toBe(true);
    expect((errA as RemoteImageError).code).toBe("worker_failed");

    const pendingB = runRemoteImage({ kind: "clipboard" }, Buffer.from([1, 2, 3]));
    await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalledTimes(2));
    workerB.emit("message", { ok: false, code: "untrusted_code" });

    let errB: unknown;
    try {
      await pendingB;
    } catch (error) {
      errB = error;
    }
    expect(isRemoteImageError(errB)).toBe(true);
    expect((errB as RemoteImageError).code).toBe("worker_failed");
  });

  it("classifies worker timeout, exit, and oversized clipboard PNG output with distinct typed codes", async () => {
    vi.useFakeTimers();
    const timeoutWorker = createMockWorker();
    mocks.fork.mockReturnValueOnce(timeoutWorker as unknown as UtilityProcess);

    const timeoutPending = runRemoteImage({ kind: "clipboard" }, Buffer.from([1, 2, 3]));
    const timeoutSettled = timeoutPending.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(20_000);
    const timeoutErr = await timeoutSettled;
    expect(isRemoteImageError(timeoutErr)).toBe(true);
    expect((timeoutErr as RemoteImageError).code).toBe("worker_timeout");
    expect(timeoutWorker.kill).toHaveBeenCalledTimes(1);

    vi.useRealTimers();

    const exitWorker = createMockWorker();
    mocks.fork.mockReturnValueOnce(exitWorker as unknown as UtilityProcess);
    const exitPending = runRemoteImage({ kind: "animated" }, Buffer.from([1, 2, 3]));
    const exitSettled = exitPending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalledTimes(2));
    exitWorker.emit("exit", 1);
    const exitErr = await exitSettled;
    expect(isRemoteImageError(exitErr)).toBe(true);
    expect((exitErr as RemoteImageError).code).toBe("worker_exited");
    expect(exitWorker.kill).not.toHaveBeenCalled();

    const oversizedWorker = createMockWorker();
    mocks.fork.mockReturnValueOnce(oversizedWorker as unknown as UtilityProcess);
    const oversizedPending = runRemoteImage({ kind: "clipboard" }, Buffer.from([1, 2, 3]));
    const oversizedSettled = oversizedPending.catch((error: unknown) => error);
    await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalledTimes(3));
    const oversizedOutput = new Uint8Array(1);
    Object.defineProperty(oversizedOutput, "length", { value: MAX_CLIPBOARD_IMAGE_BYTES + 1 });
    oversizedWorker.emit("message", {
      ok: true,
      result: { png: oversizedOutput, animatedFrameOnly: false },
    });
    const oversizedErr = await oversizedSettled;
    expect(isRemoteImageError(oversizedErr)).toBe(true);
    expect((oversizedErr as RemoteImageError).code).toBe("clipboard_png_too_large");
  });

  it("validates clipboard { png, animatedFrameOnly } worker responses and rejects malformed payloads", async () => {
    const validWorker = createMockWorker();
    mocks.fork.mockReturnValueOnce(validWorker as unknown as UtilityProcess);

    const validPending = runRemoteImage({ kind: "clipboard" }, Buffer.from([1, 2, 3]));
    await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalledTimes(1));
    validWorker.emit("message", {
      ok: true,
      result: { png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), animatedFrameOnly: true },
    });
    const validResult = await validPending;
    expect(Buffer.isBuffer(validResult.png)).toBe(true);
    expect(validResult).toEqual({
      png: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      animatedFrameOnly: true,
    });

    const malformedCases: Array<{ result: unknown; expectedCode: "worker_failed" | "decode_failed" }> = [
      { result: Buffer.from([0x89, 0x50]), expectedCode: "worker_failed" },
      { result: null, expectedCode: "worker_failed" },
      { result: { png: "not-bytes", animatedFrameOnly: false }, expectedCode: "worker_failed" },
      { result: { png: new Uint8Array([1, 2]), animatedFrameOnly: "yes" }, expectedCode: "worker_failed" },
      { result: { png: new Uint8Array([1, 2]) }, expectedCode: "worker_failed" },
      { result: { png: new Uint8Array(0), animatedFrameOnly: false }, expectedCode: "decode_failed" },
    ];

    for (const [index, testCase] of malformedCases.entries()) {
      const worker = createMockWorker();
      mocks.fork.mockReturnValueOnce(worker as unknown as UtilityProcess);
      const pending = runRemoteImage({ kind: "clipboard" }, Buffer.from([1, 2, 3]));
      const settled = pending.catch((error: unknown) => error);
      await vi.waitFor(() => expect(mocks.fork).toHaveBeenCalledTimes(index + 2));
      worker.emit("message", { ok: true, result: testCase.result });
      const err = await settled;
      expect(isRemoteImageError(err)).toBe(true);
      expect((err as RemoteImageError).code).toBe(testCase.expectedCode);
    }
  });

  it("isolates small avatar/thumbnail jobs from a full 64 MiB clipboard lane", async () => {
    const workers: MockWorker[] = [];
    mocks.fork.mockImplementation(() => {
      const worker = createMockWorker();
      workers.push(worker);
      return worker as unknown as UtilityProcess;
    });

    const sixtyFourMiB = Buffer.alloc(MAX_CLIPBOARD_IMAGE_BYTES);
    const clip1 = runRemoteImage({ kind: "clipboard" }, sixtyFourMiB);
    const clip2 = runRemoteImage({ kind: "clipboard" }, sixtyFourMiB);

    await vi.waitFor(() => expect(workers).toHaveLength(1));

    // A 3rd 64 MiB clipboard job overflows the large lane queue immediately.
    let overflowErr: unknown;
    try {
      await runRemoteImage({ kind: "clipboard" }, sixtyFourMiB);
    } catch (error) {
      overflowErr = error;
    }
    expect(isRemoteImageError(overflowErr)).toBe(true);
    expect((overflowErr as RemoteImageError).code).toBe("queue_full");

    // Small lane jobs must still start and complete immediately despite the saturated large lane.
    const tinyBytes = Buffer.alloc(1024, 1);
    const avatarJob = runRemoteImage({ kind: "avatar", size: 2 }, tinyBytes);
    const thumbJob = runRemoteImage(
      { kind: "thumbnail", width: 64, height: 64, method: "scale" },
      tinyBytes,
    );
    const animatedJob = runRemoteImage({ kind: "animated" }, tinyBytes);
    const previewJob = runRemoteImage({ kind: "url-preview-thumbnail" }, tinyBytes);

    await vi.waitFor(() => expect(workers).toHaveLength(5));

    workers[1]!.emit("message", { ok: true, result: Buffer.alloc(2 * 2 * 4, 7) });
    workers[2]!.emit("message", { ok: true, result: Buffer.from([1, 2, 3]) });
    workers[3]!.emit("message", { ok: true, result: false });
    workers[4]!.emit("message", { ok: true, result: Buffer.from([4, 5, 6]) });

    await expect(avatarJob).resolves.toHaveLength(16);
    await expect(thumbJob).resolves.toEqual(Buffer.from([1, 2, 3]));
    await expect(animatedJob).resolves.toBe(false);
    await expect(previewJob).resolves.toEqual(Buffer.from([4, 5, 6]));

    // Finishing the first 64 MiB clipboard job starts the queued second 64 MiB clipboard job.
    expect(workers).toHaveLength(5);
    workers[0]!.emit("message", {
      ok: true,
      result: { png: Buffer.from([9]), animatedFrameOnly: false },
    });
    await expect(clip1).resolves.toEqual({
      png: Buffer.from([9]),
      animatedFrameOnly: false,
    });

    await vi.waitFor(() => expect(workers).toHaveLength(6));
    workers[5]!.emit("message", {
      ok: true,
      result: { png: Buffer.from([10]), animatedFrameOnly: true },
    });
    await expect(clip2).resolves.toEqual({
      png: Buffer.from([10]),
      animatedFrameOnly: true,
    });
  });

  it("enforces active-bytes and worker caps on the large lane and wakes all fitting waiters", async () => {
    const workers: MockWorker[] = [];
    mocks.fork.mockImplementation(() => {
      const worker = createMockWorker();
      workers.push(worker);
      return worker as unknown as UtilityProcess;
    });

    // Two 40 MiB clipboard jobs cannot run concurrently (80 MiB > 64 MiB active byte cap).
    const fortyMiB = Buffer.alloc(40 * 1024 * 1024);
    const first40 = runRemoteImage({ kind: "clipboard" }, fortyMiB);
    const second40 = runRemoteImage({ kind: "clipboard" }, fortyMiB);

    await vi.waitFor(() => expect(workers).toHaveLength(1));
    await Promise.resolve();
    expect(workers).toHaveLength(1);

    workers[0]!.emit("message", {
      ok: true,
      result: { png: Buffer.from([1]), animatedFrameOnly: false },
    });
    await expect(first40).resolves.toEqual({
      png: Buffer.from([1]),
      animatedFrameOnly: false,
    });
    await vi.waitFor(() => expect(workers).toHaveLength(2));
    workers[1]!.emit("message", {
      ok: true,
      result: { png: Buffer.from([2]), animatedFrameOnly: false },
    });
    await expect(second40).resolves.toEqual({
      png: Buffer.from([2]),
      animatedFrameOnly: false,
    });

    // One 64 MiB clipboard job blocks two queued 20 MiB clipboard jobs; when it finishes,
    // both 20 MiB jobs wake concurrently (40 MiB <= 64 MiB, 2 <= maxActiveWorkers 2), while
    // a 3rd queued 1 MiB clipboard job still waits for a worker slot.
    const sixtyFourMiB = Buffer.alloc(MAX_CLIPBOARD_IMAGE_BYTES);
    const twentyMiB = Buffer.alloc(20 * 1024 * 1024);
    const oneMiB = Buffer.alloc(1024 * 1024);

    const active64 = runRemoteImage({ kind: "clipboard" }, sixtyFourMiB);
    const queued20A = runRemoteImage({ kind: "clipboard" }, twentyMiB);
    const queued20B = runRemoteImage({ kind: "clipboard" }, twentyMiB);
    const queued1C = runRemoteImage({ kind: "clipboard" }, oneMiB);

    await vi.waitFor(() => expect(workers).toHaveLength(3));
    workers[2]!.emit("message", {
      ok: true,
      result: { png: Buffer.from([3]), animatedFrameOnly: false },
    });
    await expect(active64).resolves.toEqual({
      png: Buffer.from([3]),
      animatedFrameOnly: false,
    });

    await vi.waitFor(() => expect(workers).toHaveLength(5));
    await Promise.resolve();
    expect(workers).toHaveLength(5);

    workers[3]!.emit("message", {
      ok: true,
      result: { png: Buffer.from([4]), animatedFrameOnly: false },
    });
    await expect(queued20A).resolves.toEqual({
      png: Buffer.from([4]),
      animatedFrameOnly: false,
    });

    await vi.waitFor(() => expect(workers).toHaveLength(6));
    workers[4]!.emit("message", {
      ok: true,
      result: { png: Buffer.from([5]), animatedFrameOnly: false },
    });
    workers[5]!.emit("message", {
      ok: true,
      result: { png: Buffer.from([6]), animatedFrameOnly: false },
    });
    await expect(queued20B).resolves.toEqual({
      png: Buffer.from([5]),
      animatedFrameOnly: false,
    });
    await expect(queued1C).resolves.toEqual({
      png: Buffer.from([6]),
      animatedFrameOnly: false,
    });
  });

  it("enforces active-bytes accounting on the small lane and releases capacity if fork throws", async () => {
    const workers: MockWorker[] = [];
    mocks.fork.mockImplementation(() => {
      const worker = createMockWorker();
      workers.push(worker);
      return worker as unknown as UtilityProcess;
    });

    // Small lane allows 4 MiB jobs up to 8 MiB active bytes -> 2 active, 3rd waits.
    const fourMiB = Buffer.alloc(REMOTE_IMAGE_LARGE_LANE_THRESHOLD_BYTES);
    const job1 = runRemoteImage(
      { kind: "thumbnail", width: 100, height: 100, method: "scale" },
      fourMiB,
    );
    const job2 = runRemoteImage(
      { kind: "thumbnail", width: 100, height: 100, method: "scale" },
      fourMiB,
    );
    const job3 = runRemoteImage(
      { kind: "thumbnail", width: 100, height: 100, method: "scale" },
      fourMiB,
    );

    await vi.waitFor(() => expect(workers).toHaveLength(2));
    await Promise.resolve();
    expect(workers).toHaveLength(2);

    workers[0]!.emit("message", { ok: true, result: Buffer.from([1]) });
    await expect(job1).resolves.toEqual(Buffer.from([1]));
    await vi.waitFor(() => expect(workers).toHaveLength(3));
    workers[1]!.emit("message", { ok: true, result: Buffer.from([2]) });
    workers[2]!.emit("message", { ok: true, result: Buffer.from([3]) });
    await expect(job2).resolves.toEqual(Buffer.from([2]));
    await expect(job3).resolves.toEqual(Buffer.from([3]));

    // Synchronous fork failure must release active bytes and slots cleanly.
    const sixtyFourMiB = Buffer.alloc(MAX_CLIPBOARD_IMAGE_BYTES);
    mocks.fork.mockImplementationOnce(() => {
      throw new Error("fork failed");
    });
    await expect(runRemoteImage({ kind: "clipboard" }, sixtyFourMiB)).rejects.toThrow("fork failed");

    const retry = runRemoteImage({ kind: "clipboard" }, sixtyFourMiB);
    await vi.waitFor(() => expect(workers).toHaveLength(4));
    workers[3]!.emit("message", {
      ok: true,
      result: { png: Buffer.from([4]), animatedFrameOnly: false },
    });
    await expect(retry).resolves.toEqual({
      png: Buffer.from([4]),
      animatedFrameOnly: false,
    });
  });
});
