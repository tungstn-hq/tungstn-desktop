import {
  PIXEL_FORMAT_BGRA_FOURCC,
  PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC,
  PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC,
  type NativeVideoPreparationPath,
} from "./native-video-presentation-metadata";

export interface NativePresentationFrame {
  platform: "macos" | "linux" | "windows";
  formatNamespace: "corevideo" | "drm" | "cpu" | "dxgi";
  deadlineFallback: boolean;
  decodeOutputMonotonicUs: number;
  decodeOutputWebrtcClockUs: number;
  frameToken: string;
  height: number;
  ioSurface?: Buffer;
  ntHandle?: Buffer;
  adapterLuid?: string;
  pixels?: Buffer;
  nativePixmap?: NonNullable<Electron.SharedTextureHandle["nativePixmap"]>;
  color?: { primaries: number; transfer: number; matrix: number; fullRange?: boolean };
  nativeBridgeElapsedUs: number;
  nativeReceiveMonotonicUs: number;
  pixelFormat: "bgra" | "nv12" | "i420";
  preparationDurationUs: number;
  preparationPath: NativeVideoPreparationPath;
  presentationEpoch: string;
  protocolVersion: number;
  remainingRenderLeadUs: number;
  renderLeadUs: number;
  rotationDegrees: number;
  sourcePixelFormat: number;
  surfacePixelFormat: number;
  webrtcRenderDeadlineUs: number;
  renderDeadlineEpochUs: number;
  decodeOutputEpochUs: number;
  trackId: string;
  visibleHeight: number;
  visibleWidth: number;
  visibleX: number;
  visibleY: number;
  width: number;
  zeroCpuReadback: boolean;
}

/** H.273 stream values, with the conventional SDR defaults for unspecified YUV. */
export function linuxColorSpace(frame: Pick<NativePresentationFrame, "color" | "pixelFormat" | "height">): Electron.ColorSpace {
  const color = frame.color;
  const rgb = frame.pixelFormat === "bgra";
  const hd = frame.height > 576;
  const primaries: Record<number, Electron.ColorSpace["primaries"]> = {
    1: "bt709", 4: "bt470m", 5: "bt470bg", 6: "smpte170m", 7: "smpte240m", 9: "bt2020", 12: "p3",
  };
  const transfer: Record<number, Electron.ColorSpace["transfer"]> = {
    1: "bt709", 4: "gamma22", 5: "gamma28", 6: "smpte170m", 7: "smpte240m", 8: "linear", 13: "srgb", 14: "bt2020-10", 15: "bt2020-12", 16: "pq", 18: "hlg",
  };
  const matrix: Record<number, Electron.ColorSpace["matrix"]> = {
    0: "rgb", 1: "bt709", 4: "fcc", 5: "bt470bg", 6: "smpte170m", 7: "smpte240m", 8: "ycocg", 9: "bt2020-ncl",
  };
  const decodedMatrix = matrix[color?.matrix ?? 2];
  const yuvMatrix = (decodedMatrix === "rgb" ? undefined : decodedMatrix) ?? (hd ? "bt709" : "smpte170m");
  return {
    primaries: primaries[color?.primaries ?? 2] ?? (hd || rgb ? "bt709" : "smpte170m"),
    transfer: transfer[color?.transfer ?? 2] ?? (rgb ? "srgb" : "bt709"),
    matrix: rgb ? "rgb" : yuvMatrix,
    range: (color?.fullRange ?? rgb) ? "full" : "limited",
  };
}

export function isImportableNativeFrame(frame: NativePresentationFrame): boolean {
  if (
    !Number.isSafeInteger(frame.width)
    || !Number.isSafeInteger(frame.height)
    || frame.width <= 0
    || frame.height <= 0
    || frame.width > 16_384
    || frame.height > 16_384
    || !Number.isSafeInteger(frame.visibleX)
    || !Number.isSafeInteger(frame.visibleY)
    || !Number.isSafeInteger(frame.visibleWidth)
    || !Number.isSafeInteger(frame.visibleHeight)
    || frame.visibleX < 0
    || frame.visibleY < 0
    || frame.visibleWidth <= 0
    || frame.visibleHeight <= 0
    || frame.visibleX + frame.visibleWidth > frame.width
    || frame.visibleY + frame.visibleHeight > frame.height
    || !Number.isSafeInteger(frame.preparationDurationUs)
    || frame.preparationDurationUs < 0
    || ![0, 90, 180, 270].includes(frame.rotationDegrees)
  ) {
    return false;
  }
  if (frame.platform === "windows") {
    if (frame.formatNamespace === "dxgi") {
      return frame.pixelFormat === "bgra" && frame.surfacePixelFormat === 87 && [87, 103].includes(frame.sourcePixelFormat)
        && frame.width * frame.height <= 3840 * 2160
        && Buffer.isBuffer(frame.ntHandle) && frame.ntHandle.length === 8 && frame.ntHandle.readBigUInt64LE() > 0n
        && frame.ntHandle.readBigUInt64LE() <= 0x7fff_ffff_ffff_ffffn
        && typeof frame.adapterLuid === "string" && /^[0-9a-f]{16}$/i.test(frame.adapterLuid)
        && !frame.ioSurface && !frame.nativePixmap && !frame.pixels
        && frame.color?.matrix === 0 && frame.color.fullRange === true
        && ((["direct", "gpu-conversion"].includes(frame.preparationPath) && frame.zeroCpuReadback)
          || (frame.preparationPath === "cpu-upload" && !frame.zeroCpuReadback));
    }
    return frame.formatNamespace === "cpu" && frame.pixelFormat === "i420"
      && frame.sourcePixelFormat === 1 && frame.surfacePixelFormat === 1
      && !frame.ioSurface && !frame.nativePixmap && !frame.ntHandle && isCpuFrame(frame);
  }
  if (frame.platform === "linux") {
    if (frame.formatNamespace !== "drm" || frame.ioSurface !== undefined || frame.ntHandle !== undefined) return false;
    if (frame.pixelFormat === "i420") {
      return frame.surfacePixelFormat === 0x3231_5559 && !frame.nativePixmap && isCpuFrame(frame);
    }
    const expected = frame.pixelFormat === "nv12" ? [0x3231_564e] : [0x3432_5241, 0x3432_5258];
    const pixmap = frame.nativePixmap;
    return expected.includes(frame.surfacePixelFormat) && !frame.pixels && !!pixmap
      && /^(0|[1-9][0-9]{0,19})$/.test(pixmap.modifier)
      && BigInt(pixmap.modifier) <= 0xffff_ffff_ffff_ffffn
      && pixmap.planes.length > 0 && pixmap.planes.length <= 4
      && pixmap.planes.every((plane) => Number.isSafeInteger(plane.fd) && plane.fd >= 0
        && Number.isSafeInteger(plane.stride) && plane.stride > 0
        && Number.isSafeInteger(plane.offset) && plane.offset >= 0
        && Number.isSafeInteger(plane.size) && plane.size > plane.offset && plane.size <= 256 * 1024 * 1024)
      && ((frame.preparationPath === "direct" || frame.preparationPath === "gpu-conversion")
        ? frame.zeroCpuReadback : frame.preparationPath === "cpu-upload" && !frame.zeroCpuReadback);
  }
  if (frame.platform !== "macos" || frame.formatNamespace !== "corevideo"
    || !Buffer.isBuffer(frame.ioSurface) || frame.pixels || frame.nativePixmap || frame.ntHandle) return false;
  const expectedSurfaceFormat = frame.pixelFormat === "bgra"
    ? PIXEL_FORMAT_BGRA_FOURCC
    : PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC;
  if (frame.surfacePixelFormat !== expectedSurfaceFormat) return false;
  switch (frame.preparationPath) {
    case "direct":
      return frame.sourcePixelFormat === frame.surfacePixelFormat
        && frame.zeroCpuReadback;
    case "native-pixel-transfer":
      return frame.sourcePixelFormat === PIXEL_FORMAT_NV12_FULL_RANGE_FOURCC
        && frame.surfacePixelFormat === PIXEL_FORMAT_NV12_VIDEO_RANGE_FOURCC
        && frame.zeroCpuReadback;
    case "cpu-upload":
      return frame.pixelFormat === "nv12" && !frame.zeroCpuReadback;
    default:
      return false;
  }
}

function isCpuFrame(frame: NativePresentationFrame): boolean {
  const size = frame.width * frame.height
    + 2 * Math.ceil(frame.width / 2) * Math.ceil(frame.height / 2);
  return frame.width * frame.height <= 3840 * 2160
    && Buffer.isBuffer(frame.pixels) && frame.pixels.byteLength === size
    && !frame.zeroCpuReadback
    && (frame.preparationPath === "cpu-frame" || frame.preparationPath === "cpu-readback");
}

const MICROSOFT_VENDOR_ID = 0x1414;
const SOFTWARE_RENDERER_PATTERN = /swiftshader|basic render driver|llvmpipe|softpipe|subzero|\bwarp\b/i;

function formatPciDeviceIdentity(device: Record<string, unknown>): string | undefined {
  if (
    typeof device.vendorId !== "number"
    || typeof device.deviceId !== "number"
    || !Number.isInteger(device.vendorId)
    || !Number.isInteger(device.deviceId)
    || device.vendorId <= 0
    || device.vendorId > 0xffff
    || device.deviceId < 0
    || device.deviceId > 0xffff
  ) {
    return undefined;
  }
  return `pci:${device.vendorId.toString(16).padStart(4, "0")}:${device.deviceId.toString(16).padStart(4, "0")}`;
}

/** Chromium sometimes withholds the device identity. Ambiguous/missing data stays unknown. */
export function activeGpuIdentity(info: unknown): string | undefined {
  if (!info || typeof info !== "object" || !("gpuDevice" in info) || !Array.isArray(info.gpuDevice)) {
    return undefined;
  }
  const devices = info.gpuDevice.filter(
    (device: unknown): device is Record<string, unknown> => device !== null && typeof device === "object",
  );
  const active = devices.filter((device) => device.active === true);
  if (active.length === 1) {
    const first = active[0];
    return first ? formatPciDeviceIdentity(first) : undefined;
  }
  if (active.length > 1) return undefined;

  // Fallback when Chromium omits `active: true` (e.g. partial Windows Optimus GPUInfo):
  // cross-reference ANGLE's active `auxAttributes.glRenderer` against hardware `gpuDevice` entries.
  // Never guess when renderer telemetry is missing, software-backed, or matches multiple GPUs.
  const aux = "auxAttributes" in info && info.auxAttributes !== null && typeof info.auxAttributes === "object"
    ? (info.auxAttributes as Record<string, unknown>)
    : undefined;
  const glRenderer = typeof aux?.glRenderer === "string" ? aux.glRenderer.trim() : "";
  if (!glRenderer || SOFTWARE_RENDERER_PATTERN.test(glRenderer)) return undefined;

  const hardware = devices.filter(
    (device) => formatPciDeviceIdentity(device) !== undefined && device.vendorId !== MICROSOFT_VENDOR_ID,
  );
  if (hardware.length === 0) return undefined;

  const lowerRenderer = glRenderer.toLowerCase();
  const hexIds = new Set<number>();
  for (const match of glRenderer.matchAll(/\(0x([0-9a-f]{4,8})\)/gi)) {
    const hex = match[1];
    if (!hex) continue;
    const parsed = Number.parseInt(hex, 16);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 0xffff) {
      hexIds.add(parsed);
    }
  }
  if (hexIds.size > 1) return undefined;
  if (hexIds.size === 1) {
    const [targetDeviceId] = hexIds;
    let matched = hardware.filter((device) => device.deviceId === targetDeviceId);
    if (matched.length > 1) {
      matched = matched.filter(
        (device) => typeof device.deviceString === "string"
          && device.deviceString.trim().length >= 4
          && lowerRenderer.includes(device.deviceString.trim().toLowerCase()),
      );
    }
    const single = matched.length === 1 ? matched[0] : undefined;
    return single ? formatPciDeviceIdentity(single) : undefined;
  }

  const byName = hardware.filter(
    (device) => typeof device.deviceString === "string"
      && device.deviceString.trim().length >= 4
      && lowerRenderer.includes(device.deviceString.trim().toLowerCase()),
  );
  const single = byName.length === 1 ? byName[0] : undefined;
  return single ? formatPciDeviceIdentity(single) : undefined;
}
