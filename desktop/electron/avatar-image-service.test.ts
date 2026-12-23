import { EventEmitter } from "node:events";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent, UtilityProcess } from "electron";

interface MockWorker extends EventEmitter {
  kill: ReturnType<typeof vi.fn>;
  postMessage: ReturnType<typeof vi.fn>;
}

const mocks = vi.hoisted(() => ({
  handle: vi.fn(),
  fork: vi.fn(),
  withFile: vi.fn(),
}));

vi.mock("electron", () => ({
  ipcMain: { handle: mocks.handle },
  utilityProcess: { fork: mocks.fork },
}));

vi.mock("./upload-file-ipc", () => ({
  uploadFileGrants: { withFile: mocks.withFile },
}));

import { AvatarImageService } from "./avatar-image-service";
import { imageWorkerEnv } from "./image-worker-env";

function createMockWorker(): MockWorker {
  const emitter = new EventEmitter();
  const worker = Object.assign(emitter, {
    kill: vi.fn(),
    postMessage: vi.fn(),
  });
  return worker;
}

function makeAvatarArgs(grantId: string) {
  return {
    grantId,
    target: { kind: "profile", clientId: "alice@example.org" },
    crop: { positionX: 0.5, positionY: 0.5, zoom: 1.5 },
  };
}

describe("AvatarImageService worker isolation and concurrency cap", () => {
  beforeEach(() => {
    mocks.handle.mockReset();
    mocks.fork.mockReset();
    mocks.withFile.mockReset();
    mocks.withFile.mockImplementation(
      async (_senderId: number, grantId: string, _kind: string, fn: (sourcePath: string) => Promise<void>) => {
        await fn(path.join("/tmp/staging/desktop-uploads", grantId, "source"));
      },
    );
  });

  it("forks avatar workers with isolated env, ignored stdio, and enforces the 2-worker concurrency cap", async () => {
    const workers: MockWorker[] = [];
    mocks.fork.mockImplementation(() => {
      const worker = createMockWorker();
      workers.push(worker);
      return worker as unknown as UtilityProcess;
    });

    const sidecarInvoke = vi.fn().mockResolvedValue(undefined);
    const service = new AvatarImageService({
      dirname: "/app/electron-dist",
      isDev: false,
      isTrustedIpcSender: () => true,
      sidecarInvoke,
    });
    service.registerIpc();

    const [channel, handler] = mocks.handle.mock.calls[0]!;
    expect(channel).toBe("save-avatar-image");

    const event = { sender: { id: 7 } } as unknown as IpcMainInvokeEvent;

    // Start two concurrent jobs — both should fork isolated utility processes.
    const job1 = handler(event, makeAvatarArgs("11111111-1111-4111-8111-111111111111"));
    const job2 = handler(event, makeAvatarArgs("22222222-2222-4222-8222-222222222222"));
    await vi.waitFor(() => {
      expect(workers).toHaveLength(2);
    });

    const expectedEnv = imageWorkerEnv({
      isPackaged: false,
      electronDir: "/app/electron-dist",
    });
    for (const call of mocks.fork.mock.calls) {
      expect(call[0]).toBe(path.join("/app/electron-dist", "avatar-image-worker.js"));
      expect(call[1]).toEqual([]);
      expect(call[2]).toEqual({
        serviceName: "Tungstn Avatar Image Processor",
        stdio: "ignore",
        env: expectedEnv,
      });
    }

    // A third concurrent job must fail closed without spawning another worker.
    const thirdResult = await handler(event, makeAvatarArgs("33333333-3333-4333-8333-333333333333"));
    expect(workers).toHaveLength(2);
    expect(thirdResult).toMatchObject({
      __coreInvokeError: true,
      message: "Too many avatar image jobs",
    });

    // Complete job1 and emit exit so its slot is released.
    workers[0]!.emit("spawn");
    expect(workers[0]!.postMessage).toHaveBeenCalledTimes(1);
    workers[0]!.emit("message", { ok: true, mimeType: "image/webp" });
    workers[0]!.emit("exit", 0);
    await expect(job1).resolves.toBeUndefined();
    expect(workers[0]!.kill).toHaveBeenCalledTimes(1);

    // A fourth job can now acquire the freed slot.
    const job4 = handler(event, makeAvatarArgs("44444444-4444-4444-8444-444444444444"));
    await vi.waitFor(() => {
      expect(workers).toHaveLength(3);
    });

    workers[1]!.emit("message", { ok: true, mimeType: "image/png" });
    workers[1]!.emit("exit", 0);
    workers[2]!.emit("message", { ok: true, mimeType: "image/webp" });
    workers[2]!.emit("exit", 0);
    await expect(job2).resolves.toBeUndefined();
    await expect(job4).resolves.toBeUndefined();
    expect(sidecarInvoke).toHaveBeenCalledTimes(3);
  });
});
