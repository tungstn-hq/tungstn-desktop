import sharp from "sharp";
import {
  isRemoteImageError,
  MAX_CLIPBOARD_IMAGE_BYTES,
  MAX_REMOTE_IMAGE_BYTES,
  MAX_REMOTE_IMAGE_PIXELS,
  MAX_URL_PREVIEW_THUMBNAIL_OUTPUT_BYTES,
  RemoteImageError,
  type ProcessedClipboardImage,
  type RemoteImageJob,
} from "./remote-image-contract";
import { sniffMediaContentType } from "./media-protocol-utils";

export interface ProcessRemoteImageOptions {
  maxClipboardOutputBytes?: number;
}

function isTiffHeader(bytes: Buffer): boolean {
  if (bytes.length < 4) return false;
  return (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00)
    || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  );
}

// This module runs in the utility process. Never import it into Electron main.
export function processRemoteImage(
  job: { kind: "animated" },
  bytes: Buffer,
  options?: ProcessRemoteImageOptions,
): Promise<boolean>;
export function processRemoteImage(
  job: { kind: "clipboard" },
  bytes: Buffer,
  options?: ProcessRemoteImageOptions,
): Promise<ProcessedClipboardImage>;
export function processRemoteImage(
  job: Exclude<RemoteImageJob, { kind: "animated" | "clipboard" }>,
  bytes: Buffer,
  options?: ProcessRemoteImageOptions,
): Promise<Buffer>;
export function processRemoteImage(
  job: RemoteImageJob,
  bytes: Buffer,
  options?: ProcessRemoteImageOptions,
): Promise<Buffer | boolean | ProcessedClipboardImage>;
export async function processRemoteImage(
  job: RemoteImageJob,
  bytes: Buffer,
  options?: ProcessRemoteImageOptions,
): Promise<Buffer | boolean | ProcessedClipboardImage> {
  const isClipboard = job.kind === "clipboard";
  const maxBytes = isClipboard ? MAX_CLIPBOARD_IMAGE_BYTES : MAX_REMOTE_IMAGE_BYTES;
  if (!bytes.length || bytes.length > maxBytes) {
    throw new RemoteImageError("input_too_large");
  }
  const supportedHeader = sniffMediaContentType(bytes).startsWith("image/")
    || (isClipboard && isTiffHeader(bytes));
  if (!supportedHeader) {
    throw new RemoteImageError("unsupported_image");
  }
  const failOn = job.kind === "url-preview-thumbnail" ? "error" : "warning";
  const image = sharp(bytes, { limitInputPixels: MAX_REMOTE_IMAGE_PIXELS, failOn });
  try {
    const meta = await image.metadata();
    const { width, height } = meta;
    const allowedFormats = isClipboard
      ? ["png", "jpeg", "gif", "webp", "heif", "tiff"]
      : ["png", "jpeg", "gif", "webp", "heif"];
    if (
      !width
      || !height
      || width * height > MAX_REMOTE_IMAGE_PIXELS
      || !allowedFormats.includes(meta.format)
      || (meta.format === "heif" && meta.compression !== "av1")
    ) {
      throw new RemoteImageError("unsupported_format");
    }
    if (isClipboard) {
      const maxClipboardOutputBytes = Math.min(
        options?.maxClipboardOutputBytes ?? MAX_CLIPBOARD_IMAGE_BYTES,
        MAX_CLIPBOARD_IMAGE_BYTES,
      );
      const animatedFrameOnly = meta.format !== "tiff" && (meta.pages ?? 1) > 1;
      const png = await image.autoOrient().toColourspace("srgb").png().toBuffer();
      if (!png.length) {
        throw new RemoteImageError("decode_failed");
      }
      if (png.length > maxClipboardOutputBytes) {
        throw new RemoteImageError("clipboard_png_too_large");
      }
      return { png, animatedFrameOnly };
    }
    if (job.kind === "url-preview-thumbnail") {
      if (!["png", "jpeg", "gif", "webp"].includes(meta.format)) {
        throw new RemoteImageError("unsupported_format", "Unsupported URL preview thumbnail format");
      }
      const resized = image
        .autoOrient()
        .resize(960, 540, { fit: "inside", withoutEnlargement: true });
      let previewThumbnail = await resized.clone().webp({ quality: 82 }).toBuffer();
      if (previewThumbnail.length > MAX_URL_PREVIEW_THUMBNAIL_OUTPUT_BYTES) {
        previewThumbnail = await resized.clone().webp({ quality: 60 }).toBuffer();
      }
      if (previewThumbnail.length > MAX_URL_PREVIEW_THUMBNAIL_OUTPUT_BYTES) {
        throw new RemoteImageError("output_too_large", "URL preview thumbnail exceeds byte limit");
      }
      return previewThumbnail;
    }
    if (job.kind === "animated") return (meta.pages ?? 1) > 1;
    if (job.kind === "avatar") {
      const size = job.size;
      if (!Number.isInteger(size) || size < 1 || size > 256) {
        throw new RemoteImageError("invalid_dimensions", "Invalid avatar size");
      }
      // Electron consumes a fixed-size, premultiplied BGRA bitmap. No image
      // container or metadata supplied by the peer reaches Chromium in main.
      const raw = await image.autoOrient().resize(size, size, { fit: "cover" })
        .toColourspace("srgb").ensureAlpha().raw().toBuffer();
      for (let index = 0; index < raw.length; index += 4) {
        const pixel = index / 4;
        const distance = Math.hypot(pixel % size + 0.5 - size / 2, Math.floor(pixel / size) + 0.5 - size / 2);
        const alpha = Math.round(raw[index + 3]! * Math.max(0, Math.min(1, size / 2 + 0.5 - distance)));
        const red = raw[index]!;
        raw[index] = Math.round(raw[index + 2]! * alpha / 255);
        raw[index + 1] = Math.round(raw[index + 1]! * alpha / 255);
        raw[index + 2] = Math.round(red * alpha / 255);
        raw[index + 3] = alpha;
      }
      return raw;
    }
    if (
      ![job.width, job.height].every(n => Number.isInteger(n) && n > 0 && n <= 8192)
      || job.width * job.height > MAX_REMOTE_IMAGE_PIXELS
    ) {
      throw new RemoteImageError("invalid_dimensions", "Invalid thumbnail size");
    }
    const thumbnail = await image.autoOrient().resize(job.width, job.height, {
      fit: job.method === "crop" ? "cover" : "inside", withoutEnlargement: true,
    }).png().toBuffer();
    if (thumbnail.length > MAX_REMOTE_IMAGE_BYTES) {
      throw new RemoteImageError("output_too_large", "Thumbnail exceeds byte limit");
    }
    return thumbnail;
  } catch (error) {
    if (isRemoteImageError(error)) throw error;
    if (error instanceof Error && /pixel limit/i.test(error.message)) {
      throw new RemoteImageError("unsupported_format");
    }
    throw new RemoteImageError("decode_failed");
  }
}
