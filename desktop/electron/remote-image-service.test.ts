import { EventEmitter } from "node:events";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
import { runRemoteImage } from "./remote-image-service";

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
    await expect(runRemoteImage({ kind: "url-preview-thumbnail" }, Buffer.alloc(0))).rejects.toThrow(
      "Image exceeds byte limit",
    );
    expect(mocks.fork).not.toHaveBeenCalled();
  });
});
