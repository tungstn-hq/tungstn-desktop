//! Electron preload script.
//!
//! Exposes a typed `window.electronAPI` surface to the renderer via
//! contextBridge. The renderer never touches ipcRenderer directly.

import { contextBridge, ipcRenderer, sharedTexture } from "electron";
import type { CoreCommandId } from "./core-command-ids";
import type {
  CoreCommandApi,
  CoreCommandArgs,
  ElectronAPI,
  MediaDownloadErrorCode,
  MediaDownloadFinishedEvent,
  MediaDownloadPhase,
  UploadPurpose,
} from "./preload-api";
import type { NativeVideoFrameMetadata } from "./native-video-presentation-metadata";

// Sandboxed Electron preload scripts cannot require arbitrary local modules at
// runtime. Keep this validation self-contained so compiling preload.ts does not
// emit a relative require() that prevents the entire bridge from loading.
// Keep each cross-process message bounded, including clipboard and drag-and-drop Files.
const preparingUploads = new Map<string, AbortController>();
const coreEventListeners = new Set<(payload: unknown) => void>();

function emitLocalCoreEvent(payload: unknown): void {
  for (const listener of coreEventListeners) {
    try {
      listener(payload);
    } catch (error) {
      console.error("[preload] Core event listener error:", error);
    }
  }
}

function emitStagingProgress(uploadId: string | undefined, bytesSent: number, totalBytes: number): void {
  if (!uploadId) return;
  emitLocalCoreEvent({
    domain: "AttachmentUploadProgress",
    payload: {
      progress: {
        uploadId,
        phase: "staging",
        bytesSent: Math.min(bytesSent, totalBytes),
        totalBytes,
      },
    },
  });
}

async function stageUploadFile(
  file: File,
  purpose: UploadPurpose,
  signal?: AbortSignal,
  uploadId?: string,
): Promise<string> {
  const grantId: string = await ipcRenderer.invoke("upload-file-transfer", "begin", { purpose, size: file.size });
  try {
    const chunkBytes = 1024 * 1024;
    let lastEmitAt = 0;
    emitStagingProgress(uploadId, 0, file.size);
    for (let offset = 0; offset < file.size; offset += chunkBytes) {
      signal?.throwIfAborted();
      const bytes = new Uint8Array(await file.slice(offset, offset + chunkBytes).arrayBuffer());
      await ipcRenderer.invoke("upload-file-transfer", "append", { grantId, bytes });
      const sent = Math.min(file.size, offset + bytes.byteLength);
      const now = Date.now();
      if (sent >= file.size || now - lastEmitAt >= 75) {
        lastEmitAt = now;
        emitStagingProgress(uploadId, sent, file.size);
      }
    }
    signal?.throwIfAborted();
    return grantId;
  } catch (error) {
    await ipcRenderer.invoke("upload-file-transfer", "discard", { grantId }).catch(() => {});
    throw error;
  }
}

const MEDIA_DOWNLOAD_PHASES = new Set<MediaDownloadPhase>([
  "queued",
  "connecting",
  "downloading",
  "verifying",
  "saving",
]);

const MEDIA_DOWNLOAD_ERROR_CODES = new Set<MediaDownloadErrorCode>([
  "invalid_source",
  "not_found",
  "forbidden",
  "session_invalidated",
  "rate_limited",
  "too_large",
  "stalled",
  "network",
  "integrity_mismatch",
  "unsupported_encryption",
  "disk_full",
  "cancelled",
  "too_many_concurrent_downloads",
  "internal",
  "sidecar_restarted",
  "publish_failed",
]);

function isMediaDownloadPhase(value: unknown): value is MediaDownloadPhase {
  return typeof value === "string" && MEDIA_DOWNLOAD_PHASES.has(value as MediaDownloadPhase);
}

function isMediaDownloadErrorCode(value: unknown): value is MediaDownloadErrorCode {
  return typeof value === "string" && MEDIA_DOWNLOAD_ERROR_CODES.has(value as MediaDownloadErrorCode);
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

const NATIVE_VIDEO_FRAME_KIND = "tungstn-native-video-frame";
const PRESENTATION_PROTOCOL_VERSION = 8;
const MAX_RENDER_LEAD_US = 5_000_000;

function isNativeVideoFrameMetadata(
  value: unknown,
): value is NativeVideoFrameMetadata {
  if (typeof value !== "object" || value === null) return false;
  const metadata = value as Partial<NativeVideoFrameMetadata>;
  return typeof metadata.deadlineFallback === "boolean"
    && Number.isSafeInteger(metadata.decodeOutputMonotonicUs)
    && Number.isSafeInteger(metadata.decodeOutputEpochUs)
    && Number.isSafeInteger(metadata.decodeOutputWebrtcClockUs)
    && typeof metadata.electronDeliveryMeasurementUnavailable === "boolean"
    && Number.isSafeInteger(metadata.electronDeliveryUs)
    && Number.isSafeInteger(metadata.electronImportUs)
    && Number.isSafeInteger(metadata.electronQueueWaitUs)
    && Number.isSafeInteger(metadata.electronSendMonotonicUs)
    && typeof metadata.frameId === "string"
    && (metadata.formatNamespace === "corevideo" || metadata.formatNamespace === "drm" || metadata.formatNamespace === "cpu" || metadata.formatNamespace === "dxgi")
    && metadata.kind === NATIVE_VIDEO_FRAME_KIND
    && Number.isSafeInteger(metadata.nativeBridgeElapsedUs)
    && Number.isSafeInteger(metadata.nativeReceiveMonotonicUs)
    && Number.isSafeInteger(metadata.preparationDurationUs)
    && (metadata.preparationDurationUs ?? -1) >= 0
    && (
      metadata.preparationPath === "direct"
      || metadata.preparationPath === "native-pixel-transfer"
      || metadata.preparationPath === "cpu-upload"
      || metadata.preparationPath === "cpu-frame"
      || metadata.preparationPath === "cpu-readback"
      || metadata.preparationPath === "gpu-conversion"
    )
    && typeof metadata.presentationEpoch === "string"
    && metadata.protocolVersion === PRESENTATION_PROTOCOL_VERSION
    && Number.isSafeInteger(metadata.remainingRenderLeadUs)
    && Number.isSafeInteger(metadata.renderLeadUs)
    && Number.isSafeInteger(metadata.renderDeadlineEpochUs)
    && typeof metadata.rotationDegrees === "number"
    && Number.isSafeInteger(metadata.sourcePixelFormat)
    && (metadata.sourcePixelFormat ?? -1) >= 0
    && (metadata.sourcePixelFormat ?? Number.MAX_SAFE_INTEGER) <= 0xffff_ffff
    && Number.isSafeInteger(metadata.surfacePixelFormat)
    && (metadata.surfacePixelFormat ?? -1) >= 0
    && (metadata.surfacePixelFormat ?? Number.MAX_SAFE_INTEGER) <= 0xffff_ffff
    && typeof metadata.trackId === "string"
    && Number.isSafeInteger(metadata.webrtcRenderDeadlineUs)
    && typeof metadata.zeroCpuReadback === "boolean";
}

function adjustRemainingRenderLead(
  remainingUs: number,
  elapsedUs: number,
): { fallback: boolean; remainingUs: number } {
  if (
    !Number.isSafeInteger(remainingUs)
    || remainingUs < 0
    || remainingUs > MAX_RENDER_LEAD_US
    || !Number.isSafeInteger(elapsedUs)
    || elapsedUs < 0
  ) {
    return { fallback: true, remainingUs: 0 };
  }
  const adjustedUs = remainingUs - elapsedUs;
  return adjustedUs >= 0
    ? { fallback: false, remainingUs: adjustedUs }
    : { fallback: true, remainingUs: 0 };
}

interface CoreInvokeErrorPayload {
  __coreInvokeError: true;
  error?: unknown;
  message: string;
}

function isCoreInvokeErrorPayload(value: unknown): value is CoreInvokeErrorPayload {
  return typeof value === "object"
    && value !== null
    && "__coreInvokeError" in value
    && (value as { __coreInvokeError?: unknown }).__coreInvokeError === true
    && "message" in value
    && typeof (value as { message?: unknown }).message === "string";
}

function loadCoreCommandIds(): readonly CoreCommandId[] {
  try {
    const ids = ipcRenderer.sendSync("core-command-ids");
    if (
      Array.isArray(ids) &&
      ids.every((id): id is CoreCommandId => typeof id === "string")
    ) {
      return ids;
    }
    console.error("[preload] Invalid core command id list from main process");
  } catch (error) {
    console.error("[preload] Failed to load core command ids", error);
  }
  return [];
}

const CORE_COMMAND_IDS = loadCoreCommandIds();

interface NativeEncodedVideoFramePayload {
  data: Uint8Array;
  ended: boolean;
  keyFrame: boolean;
  localPreview: boolean;
  kind: "tungstn-encoded-video-frame";
  mimeType: string;
  rtpTimestamp: number;
  ssrc: number;
  trackId: string;
}

function isNativeEncodedVideoFramePayload(
  value: unknown,
): value is NativeEncodedVideoFramePayload {
  if (typeof value !== "object" || value === null) return false;
  const payload = value as Partial<NativeEncodedVideoFramePayload>;
  return payload.kind === "tungstn-encoded-video-frame"
    && payload.data instanceof Uint8Array
    && typeof payload.ended === "boolean"
    && typeof payload.keyFrame === "boolean"
    && typeof payload.localPreview === "boolean"
    && typeof payload.mimeType === "string"
    && Number.isInteger(payload.rtpTimestamp)
    && Number.isInteger(payload.ssrc)
    && typeof payload.trackId === "string";
}

export interface ElectronDeliveryClock {
  hrtimeUs?: () => number | null;
  performanceNowMs?: () => number | null;
}

export function createElectronDeliveryEstimator(
  clock: ElectronDeliveryClock = {},
): (sendMonotonicUs: number) => number | null {
  const readHrtimeUs = clock.hrtimeUs ?? monotonicTimeUs;
  const readPerformanceNowMs = clock.performanceNowMs
    ?? (() => (typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : null));
  let minClockDeltaUs: number | null = null;
  let pendingAnchorDeltaUs: number | null = null;

  return (sendMonotonicUs: number): number | null => {
    if (!Number.isSafeInteger(sendMonotonicUs) || sendMonotonicUs <= 0) {
      return null;
    }
    const directNowUs = readHrtimeUs();
    if (directNowUs !== null) {
      const elapsedUs = directNowUs - sendMonotonicUs;
      return Number.isSafeInteger(elapsedUs)
        && elapsedUs >= 0
        && elapsedUs <= MAX_RENDER_LEAD_US
        ? elapsedUs
        : null;
    }
    const perfNowMs = readPerformanceNowMs();
    if (perfNowMs === null || !Number.isFinite(perfNowMs) || perfNowMs < 0) {
      return null;
    }
    const rendererNowUs = Math.round(perfNowMs * 1_000);
    if (!Number.isSafeInteger(rendererNowUs)) return null;
    const rawDeltaUs = rendererNowUs - sendMonotonicUs;
    if (!Number.isSafeInteger(rawDeltaUs)) return null;
    if (minClockDeltaUs === null) {
      minClockDeltaUs = rawDeltaUs;
      pendingAnchorDeltaUs = null;
      return 0;
    }
    if (rawDeltaUs >= minClockDeltaUs && rawDeltaUs - minClockDeltaUs <= MAX_RENDER_LEAD_US) {
      pendingAnchorDeltaUs = null;
      return rawDeltaUs - minClockDeltaUs;
    }
    if (rawDeltaUs < minClockDeltaUs && minClockDeltaUs - rawDeltaUs <= MAX_RENDER_LEAD_US) {
      minClockDeltaUs = rawDeltaUs;
      pendingAnchorDeltaUs = null;
      return 0;
    }
    // Large discontinuity (> MAX_RENDER_LEAD_US) in either direction: require two
    // consistent samples before re-anchoring so a single corrupt timestamp cannot
    // poison minClockDeltaUs, while genuine suspend/epoch shifts recover promptly.
    if (
      pendingAnchorDeltaUs !== null
      && Math.abs(rawDeltaUs - pendingAnchorDeltaUs) <= MAX_RENDER_LEAD_US
    ) {
      minClockDeltaUs = Math.min(pendingAnchorDeltaUs, rawDeltaUs);
      pendingAnchorDeltaUs = null;
      return rawDeltaUs - minClockDeltaUs;
    }
    pendingAnchorDeltaUs = rawDeltaUs;
    return null;
  };
}

const estimateElectronDeliveryUs = createElectronDeliveryEstimator();

let nativeVideoFrameCallback: Parameters<NonNullable<ElectronAPI["onNativeVideoFrame"]>>[0]
  | null = null;

if (process.platform === "darwin" || process.platform === "linux" || process.platform === "win32") {
  sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture }, metadata) => {
    const callback = nativeVideoFrameCallback;
    if (!isNativeVideoFrameMetadata(metadata) || !callback) {
      importedSharedTexture.release();
      return;
    }
    try {
      const electronMessageDeliveryUs = estimateElectronDeliveryUs(
        metadata.electronSendMonotonicUs,
      );
      const validMessageDelivery = electronMessageDeliveryUs !== null;
      const adjustedLead = adjustRemainingRenderLead(
        metadata.remainingRenderLeadUs,
        validMessageDelivery ? electronMessageDeliveryUs : 0,
      );
      await callback(importedSharedTexture, {
        ...metadata,
        deadlineFallback:
          metadata.deadlineFallback || adjustedLead.fallback,
        electronDeliveryMeasurementUnavailable: !validMessageDelivery,
        electronDeliveryUs: metadata.electronDeliveryUs
          + (validMessageDelivery ? electronMessageDeliveryUs : 0),
        remainingRenderLeadUs: adjustedLead.remainingUs,
      });
    } catch (error) {
      console.debug("[native-video] Failed to consume decoded frame:", error);
    } finally {
      importedSharedTexture.release();
    }
  });
  window.addEventListener("pagehide", () => {
    nativeVideoFrameCallback = null;
  });
}

// Receive-only compatibility channel. Pixels use Electron's binary structured clone; they
// never enter the JSON command/event bridge or a renderer VideoDecoder.
ipcRenderer.on("native-video-cpu-frame", async (_event, value: unknown) => {
  if (typeof value !== "object" || value === null) return;
  const payload = value as {
    metadata?: unknown; pixels?: unknown; width?: number; height?: number;
    visibleRect?: DOMRectInit;
    color?: { primaries: number; transfer: number; matrix: number; fullRange?: boolean };
  };
  if (!isNativeVideoFrameMetadata(payload.metadata)) return;
  const metadata = payload.metadata;
  let frame: VideoFrame | null = null;
  try {
    const { width, height, pixels } = payload;
    if (!nativeVideoFrameCallback || !Number.isSafeInteger(width) || !Number.isSafeInteger(height)
      || !width || !height || width < 0 || height < 0 || width * height > 3840 * 2160
      || !(pixels instanceof Uint8Array)
      || pixels.byteLength !== width * height + 2 * Math.ceil(width / 2) * Math.ceil(height / 2)
      || metadata.zeroCpuReadback
      || (metadata.preparationPath !== "cpu-frame" && metadata.preparationPath !== "cpu-readback")) return;
    const bytes = pixels.constructor === Uint8Array
      ? pixels
      : new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    frame = new VideoFrame(bytes, {
      format: "I420", codedWidth: width, codedHeight: height,
      timestamp: metadata.webrtcRenderDeadlineUs, visibleRect: payload.visibleRect,
      colorSpace: {
        primaries: payload.color?.primaries === 1 ? "bt709" : payload.color?.primaries === 6 ? "smpte170m" : undefined,
        transfer: payload.color?.transfer === 1 ? "bt709" : payload.color?.transfer === 13 ? "iec61966-2-1" : undefined,
        matrix: payload.color?.matrix === 1 ? "bt709" : payload.color?.matrix === 6 ? "smpte170m" : undefined,
        fullRange: payload.color?.fullRange,
      },
    });
    const elapsed = estimateElectronDeliveryUs(metadata.electronSendMonotonicUs);
    const validElapsed = elapsed !== null;
    const adjusted = adjustRemainingRenderLead(metadata.remainingRenderLeadUs, validElapsed ? elapsed : 0);
    const ownedFrame = frame;
    await nativeVideoFrameCallback({ getVideoFrame: () => ownedFrame.clone() }, {
      ...metadata,
      deadlineFallback: metadata.deadlineFallback || adjusted.fallback,
      electronDeliveryMeasurementUnavailable: !validElapsed,
      electronDeliveryUs: metadata.electronDeliveryUs + (validElapsed ? elapsed : 0),
      remainingRenderLeadUs: adjusted.remainingUs,
    });
  } catch (error) {
    console.debug("[native-video] CPU presentation failed:", error);
  } finally {
    frame?.close();
    ipcRenderer.send("native-video-cpu-release", metadata.frameId);
  }
});

function monotonicTimeUs(): number | null {
  const hrtime = process.hrtime?.bigint;
  return typeof hrtime === "function" ? Number(hrtime() / 1_000n) : null;
}

ipcRenderer.on("native-encoded-video-frame", (_event, value: unknown) => {
  if (!isNativeEncodedVideoFramePayload(value)) return;
  const data = value.data.byteOffset === 0
    && value.data.byteLength === value.data.buffer.byteLength
    && value.data.buffer instanceof ArrayBuffer
    ? value.data.buffer
    : Uint8Array.from(value.data).buffer;
  window.postMessage({ ...value, data }, "*", [data]);
});

async function invokeCoreCommand(
  command: CoreCommandId,
  args: CoreCommandArgs = {},
): Promise<unknown> {
  const result = await ipcRenderer.invoke("core-invoke", command, args);
  if (isCoreInvokeErrorPayload(result)) {
    throw result.error ?? new Error(result.message);
  }
  return result;
}

function createCoreCommandApi(): CoreCommandApi {
  const commands = {} as CoreCommandApi;
  for (const command of CORE_COMMAND_IDS) {
    commands[command] = (args = {}) => invokeCoreCommand(command, args);
  }
  return Object.freeze(commands);
}

const api: ElectronAPI = {
  updates: {
    status: () => ipcRenderer.invoke("update-status"),
    setMode: (mode) => ipcRenderer.invoke("update-set-mode", mode),
    check: () => ipcRenderer.invoke("update-check"),
    restart: (activity) => ipcRenderer.invoke("update-restart", activity),
    openReleases: () => ipcRenderer.invoke("update-releases"),
    online: () => ipcRenderer.send("update-online"),
    onStatus(callback) {
      const listener = (_event: unknown, status: import("./desktop-update-types").DesktopUpdateStatus) => callback(status);
      ipcRenderer.on("update-status-changed", listener);
      return () => ipcRenderer.removeListener("update-status-changed", listener);
    },
  },
  acknowledgeNavigation: (requestId) => { void ipcRenderer.invoke("navigation-ack", requestId); },
  localDrafts: {
    onFlushRequested(callback) {
      const handler = (_event: unknown, requestId: string, mode: import("./quit-preparation").DraftFlushMode) => {
        void callback(mode).then((ok) => ipcRenderer.invoke("draft-flush-complete", requestId, ok))
          .catch(() => ipcRenderer.invoke("draft-flush-complete", requestId, false));
      };
      ipcRenderer.on("draft-flush-request", handler);
      return () => ipcRenderer.removeListener("draft-flush-request", handler);
    },
    read: (clientId, roomId, threadRootId) => ipcRenderer.invoke("draft-read", clientId, roomId, threadRootId),
    write: (clientId, epoch, draft, resolvedSubmissionId) => ipcRenderer.invoke("draft-write", clientId, epoch, draft, resolvedSubmissionId),
    archiveThread: (clientId, epoch, roomId, rootId, submission) => ipcRenderer.invoke("draft-archive-thread", clientId, epoch, roomId, rootId, submission),
    recover: (clientId, roomId, threadRootId, resolvedSubmissionId) => ipcRenderer.invoke("draft-recover", clientId, roomId, threadRootId, resolvedSubmissionId),
    list: (clientId) => ipcRenderer.invoke("draft-list", clientId),
    clearAccount: (clientId) => ipcRenderer.invoke("draft-clear-account", clientId),
  },
  flushRendererStorage(clearAll) {
    ipcRenderer.send("renderer-storage-flush", clearAll);
  },
  async clearEmbedSession(options) {
    await ipcRenderer.invoke(
      "embed-session-clear",
      options === undefined ? undefined : { clearPreviewCache: options.clearPreviewCache },
    );
  },
  rendererReady() {
    ipcRenderer.send("renderer-ready");
  },

  rendererFatal(failure) {
    ipcRenderer.send("renderer-fatal", failure);
  },

  coreCommands: createCoreCommandApi(),

  onNativeVideoFrame(callback) {
    nativeVideoFrameCallback = callback;
  },

  pickUploadFiles(purpose, multiple) {
    return ipcRenderer.invoke("upload-file-transfer", "pick", { purpose, multiple });
  },
  readPickedFileChunk(grantId, offset) {
    return ipcRenderer.invoke("upload-file-transfer", "read", { grantId, offset });
  },
  discardUploadFile(grantId) {
    return ipcRenderer.invoke("upload-file-transfer", "discard", { grantId });
  },

  async prepareAttachmentFile(options) {
    const controller = new AbortController();
    if (options.uploadId) preparingUploads.set(options.uploadId, controller);
    try {
      const hasExternalGrant = typeof options.grantId === "string" && options.grantId.length > 0;
      const grantId = hasExternalGrant
        ? options.grantId
        : await stageUploadFile(options.file, "attachment", controller.signal, options.uploadId);
      try {
        if (controller.signal.aborted) {
          throw new DOMException("The operation was aborted.", "AbortError");
        }
        const result = await ipcRenderer.invoke("prepare-attachment-file", {
          grantId,
          mimeType: options.mimeType,
          uploadId: options.uploadId,
          ...(hasExternalGrant ? { retainOnError: true } : {}),
        });
        if (isCoreInvokeErrorPayload(result)) throw result.error ?? new Error(result.message);
        if (controller.signal.aborted) {
          throw new DOMException("The operation was aborted.", "AbortError");
        }
        if (!result || typeof result !== "object") {
          if (!hasExternalGrant) {
            await ipcRenderer.invoke("upload-file-transfer", "discard", { grantId }).catch(() => {});
          }
          return null;
        }
        return hasExternalGrant ? result : { ...result, grantId };
      } catch (error) {
        if (!hasExternalGrant) {
          await ipcRenderer.invoke("upload-file-transfer", "discard", { grantId }).catch(() => {});
        }
        throw error;
      }
    } finally {
      if (options.uploadId && preparingUploads.get(options.uploadId) === controller) {
        preparingUploads.delete(options.uploadId);
      }
    }
  },

  async uploadAttachmentFile(options) {
    const controller = new AbortController();
    if (options.uploadId) preparingUploads.set(options.uploadId, controller);
    try {
      const hasExternalGrant = typeof options.grantId === "string" && options.grantId.length > 0;
      const grantId = hasExternalGrant
        ? options.grantId
        : await stageUploadFile(options.file, "attachment", controller.signal, options.uploadId);
      const result = await ipcRenderer.invoke("upload-attachment-file", {
        clientId: options.clientId,
        roomId: options.roomId,
        grantId,
        filename: options.filename,
        mimeType: options.mimeType,
        uploadId: options.uploadId,
        threadRootId: options.threadRootId,
        ...(options.skipMetadataStripping ? { skipMetadataStripping: true } : {}),
        ...(hasExternalGrant ? { retainOnError: true } : {}),
      });
      if (isCoreInvokeErrorPayload(result)) throw result.error ?? new Error(result.message);
      return result && typeof result === "object" ? result : null;
    } finally {
      if (options.uploadId && preparingUploads.get(options.uploadId) === controller) {
        preparingUploads.delete(options.uploadId);
      }
    }
  },

  async cancelAttachmentUpload(uploadId) {
    preparingUploads.get(uploadId)?.abort();
    await ipcRenderer.invoke("cancel-attachment-upload", uploadId);
  },

  async uploadEmoticonFile(options) {
    const { file, grantId: providedGrantId, ...rest } = options;
    const grantId = providedGrantId ?? await stageUploadFile(file, "emoticon");
    const result = await ipcRenderer.invoke("upload-emoticon-file", {
      ...rest,
      grantId,
    });
    if (isCoreInvokeErrorPayload(result)) throw result.error ?? new Error(result.message);
  },

  async uploadPowerLevelTagIconFile(options) {
    const { file, grantId: providedGrantId, ...rest } = options;
    const grantId = providedGrantId ?? await stageUploadFile(file, "role-icon");
    const result = await ipcRenderer.invoke("upload-power-level-tag-icon-file", {
      ...rest,
      grantId,
    });
    if (isCoreInvokeErrorPayload(result)) throw result.error ?? new Error(result.message);
    if (typeof result !== "string") throw new Error("Invalid role icon upload response");
    return result;
  },

  async saveAvatarImage(options) {
    const grantId = options.grantId ?? await stageUploadFile(options.file, "avatar");
    const result = await ipcRenderer.invoke("save-avatar-image", {
      grantId,
      crop: options.crop,
      target: options.target,
      ...(options.skipMetadataStripping ? { skipMetadataStripping: true } : {}),
    });
    if (isCoreInvokeErrorPayload(result)) throw result.error ?? new Error(result.message);
  },

  requestMicrophoneAccess() {
    return ipcRenderer.invoke("request-microphone-access");
  },

  requestCameraAccess() {
    return ipcRenderer.invoke("request-camera-access");
  },

  listDisplayMediaSources(scope) {
    return ipcRenderer.invoke("list-display-media-sources", scope);
  },

  releaseNativeScreenShareSources(scope) {
    return ipcRenderer.invoke("release-native-screen-share-sources", scope);
  },

  listApplicationAudioStreams() {
    return ipcRenderer.invoke("list-application-audio-streams");
  },

  listNativeScreenAudioCandidates(scope) {
    return ipcRenderer.invoke("list-native-screen-audio-candidates", scope);
  },

  prepareApplicationAudioCapture(options) {
    return ipcRenderer.invoke("prepare-application-audio-capture", options);
  },

  async restoreApplicationAudioDefaultSource() {
    await ipcRenderer.invoke("restore-application-audio-default-source");
  },

  async releaseApplicationAudioCapture() {
    await ipcRenderer.invoke("release-application-audio-capture");
  },

  getDisplayMediaCaptureConfig() {
    return ipcRenderer.invoke("get-display-media-capture-config");
  },

  onWindowsScreenSharePickerVisible(callback) {
    const handler = (_event: unknown, visible: unknown) => {
      if (typeof visible === "boolean") callback(visible);
    };
    ipcRenderer.on("windows-screen-share-picker-visible", handler);
    return () => ipcRenderer.removeListener("windows-screen-share-picker-visible", handler);
  },

  setDisplayMediaCaptureMode(mode) {
    return ipcRenderer.invoke("set-display-media-capture-mode", mode);
  },

  setDisplayMediaSourceSelection(selection) {
    return ipcRenderer.invoke("set-display-media-source-selection", selection);
  },

  onCoreEvent(callback) {
    const handler = (_event: unknown, payload: unknown) => callback(payload);
    coreEventListeners.add(callback);
    ipcRenderer.on("core-event", handler);
    return () => {
      coreEventListeners.delete(callback);
      ipcRenderer.removeListener("core-event", handler);
    };
  },

  onAppCommand(callback) {
    const handler = (_event: unknown, command: unknown) => {
      if (typeof command === "string") {
        callback(command);
        return;
      }
      if (
        typeof command === "object" &&
        command !== null &&
        typeof (command as { id?: unknown }).id === "string"
      ) {
        const phase = (command as { phase?: unknown }).phase;
        callback({
          id: (command as { id: string }).id,
          phase:
            phase === "released" || phase === "pressed" ? phase : undefined,
        });
      }
    };
    ipcRenderer.on("app-command", handler);
    return () => ipcRenderer.removeListener("app-command", handler);
  },

  onNotificationClicked(callback, onReady) {
    let listening = true;
    const handler = (_event: unknown, payload: unknown) => callback(payload);
    ipcRenderer.on("notification-clicked", handler);
    // Main flushes its queued launch click before this handshake completes.
    const ready = () => { if (listening) onReady?.(); };
    void ipcRenderer.invoke("navigation-ready", true).then(ready, ready);
    return () => {
      listening = false;
      ipcRenderer.removeListener("notification-clicked", handler);
      void ipcRenderer.invoke("navigation-ready", false);
    };
  },

  onNotificationDelivered(callback) {
    const handler = (_event: unknown, payload: unknown) => callback(payload);
    ipcRenderer.on("notification-delivered", handler);
    return () => ipcRenderer.removeListener("notification-delivered", handler);
  },

  onInboxMentions(callback) {
    const handler = (_event: unknown, clientId: string, mentions: Parameters<typeof callback>[1]) => callback(clientId, mentions);
    ipcRenderer.on("inbox-mentions", handler);
    return () => ipcRenderer.removeListener("inbox-mentions", handler);
  },

  updateNotificationMainPolicy(policy) {
    ipcRenderer.send("notification-main-policy", policy);
  },

  updateNotificationMainContext(context) {
    ipcRenderer.send("notification-main-context", context);
  },

  setAppBadgeCount(count) {
    ipcRenderer.send("app-badge-count", count);
  },

  loadRemoteAnimatedImage(url, options) {
    return options === undefined
      ? ipcRenderer.invoke("load-remote-animated-image", url)
      : ipcRenderer.invoke("load-remote-animated-image", url, options);
  },

  openExternal(url) {
    void ipcRenderer.invoke("open-external", url);
  },

  listBundledLicenses() {
    return ipcRenderer.invoke("list-bundled-licenses");
  },

  readBundledLicense(id) {
    return ipcRenderer.invoke("read-bundled-license", id);
  },

  loginWithOAuth(options) {
    return ipcRenderer.invoke("oauth-login", options);
  },

  cancelOAuthLogin(attemptId) {
    return ipcRenderer.invoke("oauth-cancel", attemptId);
  },

  loginWithSso(options) {
    return ipcRenderer.invoke("sso-login", options);
  },

  cancelSsoLogin(attemptId) {
    return ipcRenderer.invoke("sso-cancel", attemptId);
  },

  async openInputMonitoringSettings() {
    await ipcRenderer.invoke("open-input-monitoring-settings");
  },

  selectAudioFile() {
    return ipcRenderer.invoke("select-audio-file");
  },

  readAudioFileAsDataUrl(path) {
    return ipcRenderer.invoke("read-audio-file-as-data-url", path);
  },

  registerEncryptedThumbnailSource(options) {
    return ipcRenderer.invoke("media-thumbnail-register-encrypted-source", options);
  },

  startMediaDownload(options) {
    return ipcRenderer.invoke("media-download-start", options);
  },

  cancelMediaDownload(options) {
    return ipcRenderer.invoke("media-download-cancel", options);
  },

  listActiveMediaDownloads(options) {
    return ipcRenderer.invoke("media-download-active-list", options);
  },

  listResumableMediaDownloads(options) {
    return ipcRenderer.invoke("media-download-resumable-list", options);
  },

  discardResumableMediaDownload(options) {
    return ipcRenderer.invoke("media-download-discard", options);
  },

  getMediaDownloadStatus(mediaKey, legacyMediaKey) {
    return legacyMediaKey === undefined
      ? ipcRenderer.invoke("media-download-status", mediaKey)
      : ipcRenderer.invoke("media-download-status", mediaKey, legacyMediaKey);
  },

  openMediaDownload(mediaKey) {
    return ipcRenderer.invoke("media-download-open", mediaKey);
  },

  readMediaDownload(mediaKey) {
    return ipcRenderer.invoke("media-download-read", mediaKey);
  },

  copyMediaDownloadImage(options) {
    return ipcRenderer.invoke("media-download-copy-image", options);
  },

  copyMediaDownloadFile(options) {
    return ipcRenderer.invoke("media-download-copy-file", options);
  },

  startMediaDownloadDrag(options) {
    ipcRenderer.send("media-download-start-drag", options);
  },

  readSoundboardAudio(request) {
    return ipcRenderer.invoke("read-soundboard-audio", request);
  },

  showMediaDownload(mediaKey) {
    return ipcRenderer.invoke("media-download-show", mediaKey);
  },

  onMediaDownloadProgress(callback) {
    const handler = (_event: unknown, payload: unknown) => {
      if (typeof payload !== "object" || payload === null) return;
      const record = payload as Record<string, unknown>;
      if (
        typeof record.downloadId !== "string"
        || typeof record.mediaKey !== "string"
        || !isMediaDownloadPhase(record.phase)
        || !isNonNegativeFiniteNumber(record.bytesReceived)
      ) {
        return;
      }
      const rawTotal = record.totalBytes;
      if (rawTotal !== null && rawTotal !== undefined && !isNonNegativeFiniteNumber(rawTotal)) {
        return;
      }
      callback({
        downloadId: record.downloadId,
        mediaKey: record.mediaKey,
        phase: record.phase,
        bytesReceived: record.bytesReceived,
        totalBytes: typeof rawTotal === "number" ? rawTotal : null,
      });
    };
    ipcRenderer.on("media-download-progress", handler);
    return () => ipcRenderer.removeListener("media-download-progress", handler);
  },

  onMediaDownloadFinished(callback) {
    const handler = (_event: unknown, payload: unknown) => {
      if (typeof payload !== "object" || payload === null) return;
      const record = payload as Record<string, unknown>;
      if (
        typeof record.mediaKey !== "string"
        || typeof record.filename !== "string"
      ) {
        return;
      }
      const state = record.state;
      if (state !== "completed" && state !== "cancelled" && state !== "failed") {
        return;
      }
      const event: MediaDownloadFinishedEvent = {
        filename: record.filename,
        mediaKey: record.mediaKey,
        state,
      };
      if (typeof record.downloadId === "string") event.downloadId = record.downloadId;
      if (isMediaDownloadErrorCode(record.code)) event.code = record.code;
      if (typeof record.message === "string") event.message = record.message;
      if (record.retryAfterMs === null || isNonNegativeFiniteNumber(record.retryAfterMs)) {
        event.retryAfterMs = record.retryAfterMs;
      }
      if (record.localUrl === null || typeof record.localUrl === "string") {
        event.localUrl = record.localUrl;
      }
      if (record.size === null || isNonNegativeFiniteNumber(record.size)) {
        event.size = record.size;
      }
      if (typeof record.resumable === "boolean") {
        event.resumable = record.resumable;
      }
      if (isNonNegativeFiniteNumber(record.bytesReceived)) {
        event.bytesReceived = record.bytesReceived;
      }
      if (record.totalBytes === null || isNonNegativeFiniteNumber(record.totalBytes)) {
        event.totalBytes = record.totalBytes;
      }
      callback(event);
    };
    ipcRenderer.on("media-download-finished", handler);
    return () => ipcRenderer.removeListener("media-download-finished", handler);
  },

  async writeClipboardText(text) {
    await ipcRenderer.invoke("clipboard-write-text", text);
  },
  async writeClipboardImage(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > 64 * 1024 * 1024) {
      throw new Error("Clipboard image must be a non-empty bounded byte buffer");
    }
    return ipcRenderer.invoke("clipboard-write-image", bytes);
  },
  exportEmergencyKit(request) {
    return ipcRenderer.invoke("emergency-kit-export", request);
  },
  async cancelEmergencyKitExport(operationId) {
    await ipcRenderer.invoke("emergency-kit-cancel", operationId);
  },

  getWindowShortcuts() {
    return ipcRenderer.invoke("get-window-shortcuts");
  },
  getWindowActive() {
    return ipcRenderer.invoke("get-window-active");
  },
  onWindowActiveChanged(callback) {
    const handler = (_event: unknown, active: unknown) => {
      if (typeof active === "boolean") callback(active);
    };
    ipcRenderer.on("window-active-changed", handler);
    return () => ipcRenderer.removeListener("window-active-changed", handler);
  },
  getWindowVisible() {
    return ipcRenderer.invoke("get-window-visible");
  },
  onWindowVisibleChanged(callback) {
    const handler = (_event: unknown, visible: unknown) => {
      if (typeof visible === "boolean") callback(visible);
    };
    ipcRenderer.on("window-visible-changed", handler);
    return () => ipcRenderer.removeListener("window-visible-changed", handler);
  },
  windowMinimize() {
    ipcRenderer.send("window-minimize");
  },
  windowMaximize() {
    ipcRenderer.send("window-maximize");
  },
  windowClose() {
    ipcRenderer.send("window-close");
  },

  notifyIncomingCall(payload) {
    ipcRenderer.send("voice-incoming-call-notify", payload);
  },

  getSystemThemeColors() {
    return ipcRenderer.invoke("get-system-theme-colors");
  },

  setWindowTheme(update) {
    return ipcRenderer.invoke("set-window-theme", update);
  },

  onSystemThemeColorsChanged(callback) {
    const handler = (_event: unknown, snapshot: unknown) => {
      if (
        typeof snapshot === "object"
        && snapshot !== null
        && typeof (snapshot as { shouldUseDarkColors?: unknown }).shouldUseDarkColors === "boolean"
        && typeof (snapshot as { supportsSystemColors?: unknown }).supportsSystemColors === "boolean"
      ) {
        callback(snapshot as import("./preload-api").SystemThemeSnapshot);
      }
    };
    ipcRenderer.on("system-theme-colors-changed", handler);
    return () => ipcRenderer.removeListener("system-theme-colors-changed", handler);
  },

  reloadExternalThemeFile() {
    return ipcRenderer.invoke("reload-external-theme-file");
  },

  createExternalThemeTemplate(seed) {
    return ipcRenderer.invoke("create-external-theme-template", seed);
  },

  restartForWindowTheme() {
    return ipcRenderer.invoke("restart-for-window-theme");
  },
};

contextBridge.exposeInMainWorld("electronAPI", api);

// A new preload document also reopens a CPU channel blocked by an earlier stalled document.
if (process.platform === "linux") ipcRenderer.send("native-video-renderer-ready");
