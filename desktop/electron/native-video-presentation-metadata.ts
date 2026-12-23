export const NATIVE_VIDEO_FRAME_KIND = "tungstn-native-video-frame";
export const PRESENTATION_PROTOCOL_VERSION = 8;
export const MAX_RENDER_LEAD_US = 5_000_000;
export const PIXEL_FORMAT_BGRA_FOURCC = 0x4247_5241;
export const PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC = 0x3432_3076;
export const PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC = 0x3432_3066;

export type NativeVideoPreparationPath =
  | "cpu-frame"
  | "cpu-readback"
  | "gpu-conversion"
  | "cpu-upload"
  | "direct"
  | "native-pixel-transfer";

export interface NativeVideoFrameMetadata {
  deadlineFallback: boolean;
  decodeOutputMonotonicUs: number;
  decodeOutputEpochUs: number;
  decodeOutputWebrtcClockUs: number;
  electronDeliveryMeasurementUnavailable: boolean;
  electronDeliveryUs: number;
  electronImportUs: number;
  electronQueueWaitUs: number;
  electronSendMonotonicUs: number;
  frameId: string;
  formatNamespace: "corevideo" | "drm" | "cpu" | "dxgi";
  kind: typeof NATIVE_VIDEO_FRAME_KIND;
  nativeBridgeElapsedUs: number;
  nativeReceiveMonotonicUs: number;
  preparationDurationUs: number;
  preparationPath: NativeVideoPreparationPath;
  presentationEpoch: string;
  protocolVersion: typeof PRESENTATION_PROTOCOL_VERSION;
  remainingRenderLeadUs: number;
  renderLeadUs: number;
  renderDeadlineEpochUs: number;
  rotationDegrees: number;
  sourcePixelFormat: number;
  surfacePixelFormat: number;
  trackId: string;
  webrtcRenderDeadlineUs: number;
  zeroCpuReadback: boolean;
}

export function isNativeVideoFrameMetadata(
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
    && isNonNegativeSafeInteger(metadata.preparationDurationUs)
    && isNativeVideoPreparationPath(metadata.preparationPath)
    && typeof metadata.presentationEpoch === "string"
    && metadata.protocolVersion === PRESENTATION_PROTOCOL_VERSION
    && Number.isSafeInteger(metadata.remainingRenderLeadUs)
    && Number.isSafeInteger(metadata.renderLeadUs)
    && Number.isSafeInteger(metadata.renderDeadlineEpochUs)
    && typeof metadata.rotationDegrees === "number"
    && isFourcc(metadata.sourcePixelFormat)
    && isFourcc(metadata.surfacePixelFormat)
    && typeof metadata.trackId === "string"
    && Number.isSafeInteger(metadata.webrtcRenderDeadlineUs)
    && typeof metadata.zeroCpuReadback === "boolean";
}

export function formatPixelFormatFourcc(value: number, namespace: "corevideo" | "drm" | "cpu" | "dxgi" = "corevideo"): string {
  if (!isFourcc(value)) return "invalid";
  if (namespace === "cpu") return value === 1 ? "I420 (CPU)" : `unknown CPU layout ${value}`;
  if (namespace === "dxgi") return value === 87 ? "DXGI_B8G8R8A8_UNORM (87)" : value === 103 ? "DXGI_NV12 (103)" : `DXGI format ${value}`;
  const bytes = (namespace === "drm" ? [0, 8, 16, 24] : [24, 16, 8, 0]).map((shift) => (value >>> shift) & 0xff);
  const printable = bytes.every((byte) => byte >= 0x20 && byte <= 0x7e);
  const hex = `0x${value.toString(16).padStart(8, "0")}`;
  return printable ? `'${String.fromCharCode(...bytes)}' (${hex})` : hex;
}

function isFourcc(value: unknown): value is number {
  return Number.isSafeInteger(value)
    && (value as number) >= 0
    && (value as number) <= 0xffff_ffff;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isNativeVideoPreparationPath(
  value: unknown,
): value is NativeVideoPreparationPath {
  return value === "direct"
    || value === "native-pixel-transfer"
    || value === "cpu-upload"
    || value === "cpu-frame"
    || value === "cpu-readback"
    || value === "gpu-conversion";
}

export function adjustRemainingRenderLead(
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
