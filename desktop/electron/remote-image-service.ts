import * as electron from "electron";
import path from "node:path";
import { imageWorkerEnv } from "./image-worker-env";
import {
  isRemoteImageErrorCode,
  MAX_CLIPBOARD_IMAGE_BYTES,
  MAX_REMOTE_IMAGE_BYTES,
  MAX_URL_PREVIEW_THUMBNAIL_OUTPUT_BYTES,
  RemoteImageError,
  type ProcessedClipboardImage,
  type RemoteImageJob,
} from "./remote-image-contract";

export const REMOTE_IMAGE_LARGE_LANE_THRESHOLD_BYTES = 4 * 1024 * 1024;

export const REMOTE_IMAGE_LANE_LIMITS = {
  small: {
    maxActiveWorkers: 4,
    maxActiveBytes: 8 * 1024 * 1024,
    maxWaitingJobs: 32,
    maxWaitingBytes: 32 * 1024 * 1024,
  },
  large: {
    maxActiveWorkers: 2,
    maxActiveBytes: MAX_CLIPBOARD_IMAGE_BYTES,
    maxWaitingJobs: 8,
    maxWaitingBytes: MAX_CLIPBOARD_IMAGE_BYTES,
  },
} as const;

interface WaitingEntry {
  bytes: number;
  resolve: () => void;
}

interface ImageLaneState {
  active: number;
  activeBytes: number;
  readonly maxActiveWorkers: number;
  readonly maxActiveBytes: number;
  readonly maxWaitingJobs: number;
  readonly maxWaitingBytes: number;
  waiting: WaitingEntry[];
  waitingBytes: number;
}

function createLane(limits: {
  maxActiveWorkers: number;
  maxActiveBytes: number;
  maxWaitingJobs: number;
  maxWaitingBytes: number;
}): ImageLaneState {
  return {
    active: 0,
    activeBytes: 0,
    maxActiveWorkers: limits.maxActiveWorkers,
    maxActiveBytes: limits.maxActiveBytes,
    maxWaitingJobs: limits.maxWaitingJobs,
    maxWaitingBytes: limits.maxWaitingBytes,
    waiting: [],
    waitingBytes: 0,
  };
}

// Separate small thumbnail/avatar jobs from clipboard and large-image jobs,
// bounding both active and queued input bytes in each lane.
const smallLane = createLane(REMOTE_IMAGE_LANE_LIMITS.small);
const largeLane = createLane(REMOTE_IMAGE_LANE_LIMITS.large);

function selectLane(job: RemoteImageJob, bytes: number): ImageLaneState {
  if (job.kind === "clipboard" || bytes > REMOTE_IMAGE_LARGE_LANE_THRESHOLD_BYTES) {
    return largeLane;
  }
  return smallLane;
}

function canStartNow(lane: ImageLaneState, bytes: number): boolean {
  return lane.active < lane.maxActiveWorkers && lane.activeBytes + bytes <= lane.maxActiveBytes;
}

async function reserve(lane: ImageLaneState, bytes: number): Promise<void> {
  if (lane.waiting.length === 0 && canStartNow(lane, bytes)) {
    lane.active += 1;
    lane.activeBytes += bytes;
    return;
  }
  if (lane.waiting.length >= lane.maxWaitingJobs || lane.waitingBytes + bytes > lane.maxWaitingBytes) {
    throw new RemoteImageError("queue_full");
  }
  lane.waitingBytes += bytes;
  await new Promise<void>((resolve) => {
    lane.waiting.push({ bytes, resolve });
  });
}

function release(lane: ImageLaneState, bytes: number): void {
  lane.active -= 1;
  lane.activeBytes -= bytes;
  while (lane.waiting.length > 0) {
    const next = lane.waiting[0]!;
    if (!canStartNow(lane, next.bytes)) break;
    lane.waiting.shift();
    lane.waitingBytes -= next.bytes;
    lane.active += 1;
    lane.activeBytes += next.bytes;
    next.resolve();
  }
}

export function runRemoteImage(job: { kind: "animated" }, bytes: Buffer): Promise<boolean>;
export function runRemoteImage(job: { kind: "clipboard" }, bytes: Buffer): Promise<ProcessedClipboardImage>;
export function runRemoteImage(
  job: Exclude<RemoteImageJob, { kind: "animated" | "clipboard" }>,
  bytes: Buffer,
): Promise<Buffer>;
export async function runRemoteImage(
  job: RemoteImageJob,
  bytes: Buffer,
): Promise<Buffer | boolean | ProcessedClipboardImage> {
  const maxBytes = job.kind === "clipboard" ? MAX_CLIPBOARD_IMAGE_BYTES : MAX_REMOTE_IMAGE_BYTES;
  const maxOutputBytes = job.kind === "url-preview-thumbnail"
    ? MAX_URL_PREVIEW_THUMBNAIL_OUTPUT_BYTES
    : maxBytes;
  const inputBytes = bytes.length;
  if (!inputBytes || inputBytes > maxBytes) {
    throw new RemoteImageError("input_too_large");
  }
  const lane = selectLane(job, inputBytes);
  await reserve(lane, inputBytes);
  try {
    return await new Promise<Buffer | boolean | ProcessedClipboardImage>((resolve, reject) => {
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
      let settled = false;
      const finish = (
        outcome:
          | { ok: true; value: Buffer | boolean | ProcessedClipboardImage }
          | { ok: false; error: RemoteImageError },
        killWorker = true,
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killWorker) worker.kill();
        if (outcome.ok) resolve(outcome.value);
        else reject(outcome.error);
      };
      const timer = setTimeout(
        () => finish({ ok: false, error: new RemoteImageError("worker_timeout") }),
        job.kind === "clipboard" ? 20_000 : 10_000,
      );
      worker.once("exit", () => {
        finish({ ok: false, error: new RemoteImageError("worker_exited") }, false);
      });
      worker.once("error", () => {
        finish({ ok: false, error: new RemoteImageError("worker_failed") });
      });
      worker.once("message", (message: unknown) => {
        if (typeof message !== "object" || message === null) {
          finish({ ok: false, error: new RemoteImageError("worker_failed") });
          return;
        }
        const record = message as { ok?: unknown; result?: unknown; code?: unknown };
        if (record.ok === true) {
          const value = record.result;
          if (job.kind === "animated") {
            if (typeof value === "boolean") {
              finish({ ok: true, value });
              return;
            }
            finish({ ok: false, error: new RemoteImageError("worker_failed") });
            return;
          }
          if (job.kind === "clipboard") {
            if (typeof value !== "object" || value === null) {
              finish({ ok: false, error: new RemoteImageError("worker_failed") });
              return;
            }
            const clipboardResult = value as { png?: unknown; animatedFrameOnly?: unknown };
            if (
              !(clipboardResult.png instanceof Uint8Array)
              || typeof clipboardResult.animatedFrameOnly !== "boolean"
            ) {
              finish({ ok: false, error: new RemoteImageError("worker_failed") });
              return;
            }
            if (clipboardResult.png.length === 0 || clipboardResult.png.byteLength === 0) {
              finish({ ok: false, error: new RemoteImageError("decode_failed") });
              return;
            }
            if (
              clipboardResult.png.length > maxOutputBytes
              || clipboardResult.png.byteLength > maxOutputBytes
            ) {
              finish({ ok: false, error: new RemoteImageError("clipboard_png_too_large") });
              return;
            }
            finish({
              ok: true,
              value: {
                png: Buffer.from(clipboardResult.png),
                animatedFrameOnly: clipboardResult.animatedFrameOnly,
              },
            });
            return;
          }
          if (value instanceof Uint8Array) {
            if (value.length === 0 || value.byteLength === 0) {
              finish({ ok: false, error: new RemoteImageError("decode_failed") });
              return;
            }
            if (value.length > maxOutputBytes || value.byteLength > maxOutputBytes) {
              finish({ ok: false, error: new RemoteImageError("output_too_large") });
              return;
            }
            if (job.kind === "avatar" && value.length !== job.size * job.size * 4) {
              finish({ ok: false, error: new RemoteImageError("worker_failed") });
              return;
            }
            finish({ ok: true, value: Buffer.from(value) });
            return;
          }
          finish({ ok: false, error: new RemoteImageError("worker_failed") });
          return;
        }
        if (record.ok === false && isRemoteImageErrorCode(record.code)) {
          finish({ ok: false, error: new RemoteImageError(record.code) });
          return;
        }
        finish({ ok: false, error: new RemoteImageError("worker_failed") });
      });
      worker.once("spawn", () => {
        try {
          worker.postMessage({ job, bytes });
        } catch {
          finish({ ok: false, error: new RemoteImageError("worker_failed") });
        }
      });
    });
  } finally {
    release(lane, inputBytes);
  }
}
