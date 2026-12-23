import * as electron from "electron";
import path from "node:path";
import { imageWorkerEnv } from "./image-worker-env";
import {
  MAX_CLIPBOARD_IMAGE_BYTES,
  MAX_REMOTE_IMAGE_BYTES,
  type RemoteImageJob,
} from "./remote-image-contract";

// Reserve worker slots before forking and bound queued input when many thumbnails arrive together.
let active = 0;
let waitingBytes = 0;
const waiting: Array<() => void> = [];
async function reserve(bytes: number): Promise<void> {
  if (active < 4) {
    active++;
    return;
  }
  if (waiting.length >= 32 || bytes + waitingBytes > 64 * 1024 * 1024) throw new Error("Image processing queue is full");
  waitingBytes += bytes;
  await new Promise<void>(resolve => waiting.push(resolve));
  waitingBytes -= bytes;
}

export function runRemoteImage(job: { kind: "animated" }, bytes: Buffer): Promise<boolean>;
export function runRemoteImage(job: Exclude<RemoteImageJob, { kind: "animated" }>, bytes: Buffer): Promise<Buffer>;
export async function runRemoteImage(job: RemoteImageJob, bytes: Buffer): Promise<Buffer | boolean> {
  const maxBytes = job.kind === "clipboard" ? MAX_CLIPBOARD_IMAGE_BYTES : MAX_REMOTE_IMAGE_BYTES;
  if (!bytes.length || bytes.length > maxBytes) throw new Error("Image exceeds byte limit");
  await reserve(bytes.length);
  try {
    return await new Promise<Buffer | boolean>((resolve, reject) => {
      const isPackaged = "app" in electron && electron.app?.isPackaged === true;
      const worker = electron.utilityProcess.fork(path.join(__dirname, "remote-image-worker.js"), [], {
        serviceName: "Tungstn Remote Image Processor",
        stdio: "ignore",
        env: imageWorkerEnv({
          isPackaged,
          electronDir: __dirname,
          resourcesPath: process.resourcesPath,
        }),
      });
      const stop = () => { clearTimeout(timer); worker.kill(); };
      const fail = () => { stop(); reject(new Error("Image processing failed")); };
      const timer = setTimeout(fail, job.kind === "clipboard" ? 20_000 : 10_000);
      worker.once("exit", () => { clearTimeout(timer); reject(new Error("Image processor exited")); });
      worker.once("error", fail);
      worker.once("message", (message: { ok?: boolean; result?: unknown } | null) => {
        const value = message?.result;
        if (message?.ok === true && job.kind === "animated" && typeof value === "boolean") {
          stop(); resolve(value);
        } else if (message?.ok === true && job.kind !== "animated" && value instanceof Uint8Array
            && value.length > 0 && value.length <= maxBytes
            && (job.kind !== "avatar" || value.length === job.size * job.size * 4)) {
          stop(); resolve(Buffer.from(value));
        } else fail();
      });
      worker.once("spawn", () => { try { worker.postMessage({ job, bytes }); } catch { fail(); } });
    });
  } finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}
