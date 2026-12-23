import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { writeClipboardImage } from "@/lib/clipboard";
import { isMxcUrl } from "@/shared/media-thumbnail-cache-url";
import { fetchPlayableMediaBytes, mediaBlobType } from "./media-download-service";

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
  localMediaKey: string | null;
  localUrl: string | null;
  mimeType?: string | null;
  sourceJson?: string | null;
  url: string;
}

const BASE64_DATA_IMAGE_RE = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i;

function decodeDataImageUrl(
  dataUrl: string,
  preferredMimeType?: string | null,
): OriginalImagePayload {
  const match = BASE64_DATA_IMAGE_RE.exec(dataUrl);
  if (!match) {
    throw new Error("Unsupported image preview data URL");
  }
  const binary = window.atob(match[2]!);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return {
    bytes,
    mimeType: mediaBlobType(preferredMimeType, match[1]),
  };
}

export function useImageClipboardCopy({
  clientId,
  externalPreviewUrl,
  feedbackMs = 1600,
  loadOriginalImage,
  localMediaKey,
  localUrl,
  mimeType,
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
        let payload: OriginalImagePayload;
        if (loadOriginalImage) {
          payload = await loadOriginalImage();
        } else if (hasMatrixSource) {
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
        } else if (hasDataImagePreview && externalPreviewUrl) {
          payload = decodeDataImageUrl(externalPreviewUrl, mimeType);
        } else {
          throw new Error("Original image source is unavailable");
        }

        if (requestRef.current !== currentRequest) return;
        await writeClipboardImage(payload.bytes, payload.mimeType);
        if (requestRef.current !== currentRequest) return;

        setState({ scopeKey, isCopying: false, copied: true });
        timerRef.current = setTimeout(() => {
          if (requestRef.current !== currentRequest) return;
          setState({ scopeKey, isCopying: false, copied: false });
          timerRef.current = null;
        }, feedbackMs);
      } catch {
        if (requestRef.current !== currentRequest) return;
        setState({ scopeKey, isCopying: false, copied: false });
        toast.error(t("common.errors.copyFailed", {
          defaultValue: "Could not copy to clipboard. Please try again.",
        }));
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
    localMediaKey,
    localUrl,
    mimeType,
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
