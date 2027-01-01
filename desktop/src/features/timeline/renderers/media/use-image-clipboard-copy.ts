import type { TFunction } from "i18next";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { downloadKeyClientId } from "../../../../../electron/download-key";
import {
  ClipboardImageError,
  isClipboardImageError,
  MAX_CLIPBOARD_IMAGE_BYTES,
} from "@/core/platform/clipboard-image-error";
import {
  canCopyMediaDownloadImage,
  copyMediaDownloadImage,
  isMediaDownloadMissingError,
} from "@/core/platform/media-downloads";
import { writeClipboardImage, type ClipboardImageResult } from "@/lib/clipboard";
import { isMxcUrl } from "@/shared/media-thumbnail-cache-url";
import {
  base64ToArrayBuffer,
  fetchMediaBytes,
  fetchPlayableMediaBytes,
  mediaBlobType,
  MediaDownloadReadError,
} from "./media-download-service";

export interface OriginalImagePayload {
  bytes: Uint8Array;
  mimeType?: string;
}

export interface ImageClipboardCopyController {
  copied: boolean;
  handleCopy: () => void;
  isCopying: boolean;
}

interface UseImageClipboardCopyOptions {
  clientId?: string | null;
  externalPreviewUrl?: string | null;
  feedbackMs?: number;
  loadOriginalImage?: () => Promise<OriginalImagePayload>;
  loadedBlob?: Blob | null;
  localMediaKey: string | null;
  localUrl: string | null;
  mimeType?: string | null;
  onLocalDownloadMissing?: () => void;
  sourceJson?: string | null;
  url: string;
}

const BASE64_DATA_IMAGE_RE = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i;

export function decodeDataImageUrl(
  dataUrl: string,
  preferredMimeType?: string | null,
): OriginalImagePayload {
  const match = BASE64_DATA_IMAGE_RE.exec(dataUrl);
  if (!match) {
    throw new Error("Unsupported image preview data URL");
  }
  const bytes = new Uint8Array(
    base64ToArrayBuffer(match[2]!, {
      maxBytes: MAX_CLIPBOARD_IMAGE_BYTES,
      onTooLarge: () => new ClipboardImageError("input_too_large"),
    }),
  );
  if (bytes.byteLength === 0) {
    throw new Error("Unsupported image preview data URL");
  }
  return {
    bytes,
    mimeType: mediaBlobType(preferredMimeType, match[1]),
  };
}

export function describeImageCopyError(error: unknown, t: TFunction): string {
  if (isClipboardImageError(error)) {
    switch (error.code) {
      case "clipboard_png_too_large":
        return t("timeline.media.image.errors.copyPngTooLarge", {
          defaultValue: "Image is too large to copy to the clipboard as PNG. Download it instead.",
        });
      case "input_too_large":
      case "output_too_large":
        return t("timeline.media.image.errors.copyTooLarge", {
          defaultValue: "Image is too large to copy to the clipboard. Download it instead.",
        });
      case "unsupported_image":
      case "unsupported_format":
      case "invalid_dimensions":
        return t("timeline.media.image.errors.copyUnsupported", {
          defaultValue: "This image format or size cannot be copied to the clipboard.",
        });
      case "decode_failed":
        return t("timeline.media.image.errors.copyDecodeFailed", {
          defaultValue: "Could not decode this image for the clipboard.",
        });
      case "queue_full":
      case "worker_timeout":
      case "worker_exited":
      case "worker_failed":
        break;
    }
  }
  if (error instanceof MediaDownloadReadError && error.reason === "too_large") {
    return t("timeline.media.image.errors.copyTooLarge", {
      defaultValue: "Image is too large to copy to the clipboard. Download it instead.",
    });
  }
  return t("common.errors.copyFailed", {
    defaultValue: "Could not copy to clipboard. Please try again.",
  });
}

async function readLoadedBlobPayload(
  blob: Blob,
  preferredMimeType?: string | null,
): Promise<OriginalImagePayload> {
  if (blob.size === 0) {
    throw new Error("Could not copy image to the clipboard.");
  }
  if (blob.size > MAX_CLIPBOARD_IMAGE_BYTES) {
    throw new ClipboardImageError("input_too_large");
  }
  const buffer = await blob.arrayBuffer();
  return {
    bytes: new Uint8Array(buffer),
    mimeType: mediaBlobType(preferredMimeType, blob.type),
  };
}

export function useImageClipboardCopy({
  clientId,
  externalPreviewUrl,
  feedbackMs = 1600,
  loadOriginalImage,
  loadedBlob,
  localMediaKey,
  localUrl,
  mimeType,
  onLocalDownloadMissing,
  sourceJson,
  url,
}: UseImageClipboardCopyOptions): ImageClipboardCopyController | undefined {
  const { t } = useTranslation();
  const hasMatrixSource = Boolean(clientId && (sourceJson || isMxcUrl(url)));
  const hasDataImagePreview = Boolean(externalPreviewUrl && BASE64_DATA_IMAGE_RE.test(externalPreviewUrl));
  const available = Boolean(loadOriginalImage || hasMatrixSource || hasDataImagePreview);
  const scopeKey = JSON.stringify([clientId ?? null, url, sourceJson ?? null, externalPreviewUrl ?? null]);

  const [state, setState] = useState<{ scopeKey: string; isCopying: boolean; copied: boolean }>({
    scopeKey,
    isCopying: false,
    copied: false,
  });
  const requestRef = useRef(0);
  const inFlightRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    requestRef.current += 1;
    inFlightRef.current = false;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setState({ scopeKey, isCopying: false, copied: false });
    return () => {
      requestRef.current += 1;
      inFlightRef.current = false;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [scopeKey]);

  const handleCopy = useCallback(() => {
    if (!available || inFlightRef.current) return;
    const currentRequest = requestRef.current + 1;
    requestRef.current = currentRequest;
    inFlightRef.current = true;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setState({ scopeKey, isCopying: true, copied: false });

    void (async () => {
      try {
        let copyResult: ClipboardImageResult = { animatedFrameOnly: false };
        if (loadOriginalImage) {
          const payload = await loadOriginalImage();
          if (requestRef.current !== currentRequest) return;
          copyResult = await writeClipboardImage(payload.bytes, payload.mimeType);
        } else if (hasMatrixSource) {
          let copiedDirectly = false;
          let localDownloadMissing = false;
          if (
            canCopyMediaDownloadImage()
            && clientId
            && localMediaKey
            && localUrl
            && downloadKeyClientId(localMediaKey) === clientId
          ) {
            try {
              copyResult = await copyMediaDownloadImage({ clientId, mediaKey: localMediaKey });
              copiedDirectly = true;
            } catch (error) {
              if (!isMediaDownloadMissingError(error)) {
                throw error;
              }
              if (requestRef.current !== currentRequest) return;
              onLocalDownloadMissing?.();
              localDownloadMissing = true;
            }
          }

          if (!copiedDirectly) {
            if (requestRef.current !== currentRequest) return;
            let payload: OriginalImagePayload;
            if (loadedBlob) {
              payload = await readLoadedBlobPayload(loadedBlob, mimeType);
            } else if (localDownloadMissing) {
              const response = await fetchMediaBytes({ clientId, sourceJson, url });
              payload = {
                bytes: new Uint8Array(response.bytes),
                mimeType: mediaBlobType(mimeType, response.mimeType),
              };
            } else {
              const response = await fetchPlayableMediaBytes({
                clientId,
                localMediaKey,
                localUrl,
                sourceJson,
                url,
              });
              payload = {
                bytes: new Uint8Array(response.bytes),
                mimeType: mediaBlobType(mimeType, response.mimeType),
              };
            }

            if (requestRef.current !== currentRequest) return;
            copyResult = await writeClipboardImage(payload.bytes, payload.mimeType);
          }
        } else if (hasDataImagePreview && externalPreviewUrl) {
          const payload = decodeDataImageUrl(externalPreviewUrl, mimeType);
          if (requestRef.current !== currentRequest) return;
          copyResult = await writeClipboardImage(payload.bytes, payload.mimeType);
        } else {
          throw new Error("Original image source is unavailable");
        }

        if (requestRef.current !== currentRequest) return;

        setState({ scopeKey, isCopying: false, copied: true });
        if (copyResult.animatedFrameOnly) {
          toast.info(
            t("timeline.media.image.notices.copiedStaticFrame", {
              defaultValue: "Copied first frame as a static image.",
            }),
          );
        }
        timerRef.current = setTimeout(() => {
          if (requestRef.current !== currentRequest) return;
          setState({ scopeKey, isCopying: false, copied: false });
          timerRef.current = null;
        }, feedbackMs);
      } catch (error) {
        if (requestRef.current !== currentRequest) return;
        setState({ scopeKey, isCopying: false, copied: false });
        toast.error(describeImageCopyError(error, t));
      } finally {
        if (requestRef.current === currentRequest) {
          inFlightRef.current = false;
        }
      }
    })();
  }, [
    available,
    clientId,
    externalPreviewUrl,
    feedbackMs,
    hasDataImagePreview,
    hasMatrixSource,
    loadOriginalImage,
    loadedBlob,
    localMediaKey,
    localUrl,
    mimeType,
    onLocalDownloadMissing,
    scopeKey,
    sourceJson,
    t,
    url,
  ]);

  if (!available) return undefined;

  const isCurrentScope = state.scopeKey === scopeKey;
  return {
    copied: isCurrentScope && state.copied,
    handleCopy,
    isCopying: isCurrentScope && state.isCopying,
  };
}
