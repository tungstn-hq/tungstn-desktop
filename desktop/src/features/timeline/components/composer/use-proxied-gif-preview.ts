import { useLayoutEffect, useRef, useState } from "react";
import { getRemoteAnimatedImageLoader } from "@/core/platform/remote-animated-image";
import { useClientStore } from "@/stores/client-store";
import {
  clearProxiedGifPreviewCacheForTest,
  loadRemoteAnimatedImageForClient,
  PreviewCancelledError,
  retainCachedRemoteAnimatedImage,
  type RemoteAnimatedImageHandle,
} from "../../model/remote-animated-image-cache";
import { isAllowedSameOriginBlobUrl } from "../../renderers/media/image-message";
import { normalizeProxyableRemoteAnimatedImageUrl } from "../../renderers/text/remote-animated-image";

export { clearProxiedGifPreviewCacheForTest };

const DIRECT_PREVIEW_URL_PATTERN = /^(tungstn-media-playback:|tungstn-media-cache:|tungstn-media-download:|data:image\/(webp|gif|png|jpeg);base64,)/i;

export function isAllowedDirectPreviewUrl(url: string): boolean {
  return DIRECT_PREVIEW_URL_PATTERN.test(url) || isAllowedSameOriginBlobUrl(url);
}

export function useProxiedGifPreview(
  previewUrl: string | null | undefined,
  onPreviewError?: (previewKey: string) => void,
  clientId?: string | null,
): string | null {
  const activeClientId = useClientStore((state) => state.activeClientId);
  const scopeClientId = clientId ?? activeClientId ?? "";
  const normalizedUrl = previewUrl?.trim() ?? "";
  const directAllowed = Boolean(normalizedUrl && isAllowedDirectPreviewUrl(normalizedUrl));
  const canonicalRemoteUrl = normalizedUrl && !directAllowed
    ? normalizeProxyableRemoteAnimatedImageUrl(normalizedUrl)
    : null;
  const proxyable = Boolean(canonicalRemoteUrl);
  const disallowed = Boolean(normalizedUrl && !directAllowed && !proxyable);
  const scopeKey = canonicalRemoteUrl ? `${scopeClientId}\u001f${canonicalRemoteUrl}` : "";
  const [resolved, setResolved] = useState<{ scopeKey: string; src: string } | null>(null);
  const onErrorRef = useRef(onPreviewError);
  onErrorRef.current = onPreviewError;

  useLayoutEffect(() => {
    if (!previewUrl || !normalizedUrl || directAllowed) {
      setResolved((current) => (current === null ? current : null));
      return;
    }
    if (disallowed || !canonicalRemoteUrl) {
      setResolved((current) => (current === null ? current : null));
      onErrorRef.current?.(previewUrl);
      return;
    }

    const cached = retainCachedRemoteAnimatedImage(scopeClientId, canonicalRemoteUrl, {
      allowPreviewAlias: false,
    });
    if (cached) {
      setResolved({ scopeKey, src: cached.objectUrl });
      return () => {
        cached.release();
      };
    }

    const loader = getRemoteAnimatedImageLoader();
    if (!loader) return;

    let cancelled = false;
    let activeHandle: RemoteAnimatedImageHandle | null = null;

    void loadRemoteAnimatedImageForClient(scopeClientId, canonicalRemoteUrl, {
      priority: "normal",
      isCancelled: () => cancelled,
      loader,
    }).then(
      (result) => {
        if (result.ok) {
          if (cancelled) {
            result.handle.release();
            return;
          }
          activeHandle = result.handle;
          setResolved({ scopeKey, src: result.handle.objectUrl });
          return;
        }
        if (!cancelled && result.reason !== "cleared") {
          onErrorRef.current?.(previewUrl);
        }
      },
      (error) => {
        if (!cancelled && !(error instanceof PreviewCancelledError)) {
          onErrorRef.current?.(previewUrl);
        }
      },
    );

    return () => {
      cancelled = true;
      activeHandle?.release();
      activeHandle = null;
    };
  }, [canonicalRemoteUrl, directAllowed, disallowed, normalizedUrl, previewUrl, scopeClientId, scopeKey]);

  if (!normalizedUrl) return null;
  if (directAllowed) return normalizedUrl;
  if (!proxyable) return null;
  return resolved?.scopeKey === scopeKey ? resolved.src : null;
}
