import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  ClipboardImageError,
  MAX_CLIPBOARD_IMAGE_BYTES,
} from "@/core/platform/clipboard-image-error";
import { writeClipboardImage, type ClipboardImageResult } from "@/lib/clipboard";
import { isMxcUrl } from "@/shared/media-thumbnail-cache-url";
import { fetchMediaBytes } from "./media-download-service";
import { describeImageCopyError } from "./use-image-clipboard-copy";

export interface VideoFrameClipboardCopyController {
  copied: boolean;
  handleCopyFrame: () => void;
  isCopying: boolean;
}

interface UseVideoFrameClipboardCopyOptions {
  clientId?: string | null;
  effectiveUrl: string | null;
  feedbackMs?: number;
  frameReady: boolean;
  getVideoElement: () => HTMLVideoElement | null;
  thumbnailUrl?: string | null;
}

async function captureLiveBlobVideoFramePng(video: HTMLVideoElement): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  const context = canvas.getContext("2d");
  if (!context) {
    throw new Error("Canvas context unavailable");
  }
  context.drawImage(video, 0, 0);
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, "image/png");
  });
  if (!blob || blob.size === 0) {
    throw new Error("Could not encode video frame as PNG");
  }
  if (blob.size > MAX_CLIPBOARD_IMAGE_BYTES) {
    throw new ClipboardImageError("clipboard_png_too_large");
  }
  const buffer = await blob.arrayBuffer();
  return new Uint8Array(buffer);
}

export function useVideoFrameClipboardCopy({
  clientId,
  effectiveUrl,
  feedbackMs = 1600,
  frameReady,
  getVideoElement,
  thumbnailUrl,
}: UseVideoFrameClipboardCopyOptions): VideoFrameClipboardCopyController | undefined {
  const { t } = useTranslation();
  const canCaptureLiveBlobFrame = Boolean(effectiveUrl?.startsWith("blob:") && frameReady);
  const hasMxcThumbnail = Boolean(clientId && isMxcUrl(thumbnailUrl));
  const available = canCaptureLiveBlobFrame || hasMxcThumbnail;
  const scopeKey = JSON.stringify([clientId ?? null, effectiveUrl ?? null, thumbnailUrl ?? null]);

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

  const handleCopyFrame = useCallback(() => {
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
        let copyResult: ClipboardImageResult;
        const video = getVideoElement();
        const canCaptureNow = Boolean(
          effectiveUrl?.startsWith("blob:")
          && video
          && video.readyState >= 2
          && video.videoWidth > 0
          && video.videoHeight > 0
          && (!video.currentSrc || video.currentSrc.startsWith("blob:")),
        );

        if (canCaptureNow && video) {
          const bytes = await captureLiveBlobVideoFramePng(video);
          if (requestRef.current !== currentRequest) return;
          copyResult = await writeClipboardImage(bytes, "image/png");
        } else if (hasMxcThumbnail && clientId && thumbnailUrl) {
          const response = await fetchMediaBytes({ clientId, url: thumbnailUrl });
          if (requestRef.current !== currentRequest) return;
          copyResult = await writeClipboardImage(new Uint8Array(response.bytes), response.mimeType);
        } else {
          throw new Error("Video frame is unavailable");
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
    effectiveUrl,
    feedbackMs,
    getVideoElement,
    hasMxcThumbnail,
    scopeKey,
    t,
    thumbnailUrl,
  ]);

  if (!available) return undefined;

  const isCurrentScope = state.scopeKey === scopeKey;
  return {
    copied: isCurrentScope && state.copied,
    handleCopyFrame,
    isCopying: isCurrentScope && state.isCopying,
  };
}
