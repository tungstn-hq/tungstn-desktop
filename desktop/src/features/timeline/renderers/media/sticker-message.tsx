import { useRef, useState, type CSSProperties } from "react";
import { useWindowActive } from "@/hooks/use-window-active";
import {
  buildTimelineImagePreviewCacheUrl,
  scopedMediaUrl,
} from "@/shared/media-thumbnail-cache-url";
import { useAnimatedImagePlaybackHover } from "./animated-image-playback-context";
import { FileMessage } from "./file-message";
import { CanvasPosterImage, useGeneratedStaticImagePoster } from "./image-static-poster";

const STICKER_STATIC_THUMBNAIL_DIMENSION = 256;
const STICKER_IMAGE_CLASS_NAME = "block h-32 w-32 object-contain";
const STICKER_CANVAS_STYLE: CSSProperties = {
  display: "block",
  height: "100%",
  width: "100%",
};

export function StickerMessage({
  clientId,
  body,
  url,
  previewMedia,
  autoplayGifs = false,
}: {
  clientId?: string | null;
  body: string;
  url: string;
  previewMedia: boolean;
  autoplayGifs?: boolean;
}) {
  const isWindowActive = useWindowActive();
  const ancestorPlaybackHover = useAnimatedImagePlaybackHover();
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const pointerFocusRef = useRef(false);
  const [failedStaticThumbnailSrc, setFailedStaticThumbnailSrc] = useState<string | null>(null);

  const originalSrc = scopedMediaUrl(clientId, url);
  const staticThumbnailSrc = originalSrc && previewMedia
    ? buildTimelineImagePreviewCacheUrl({
        animated: false,
        clientId,
        height: STICKER_STATIC_THUMBNAIL_DIMENSION,
        method: "scale",
        originalSource: url,
        source: url,
        width: STICKER_STATIC_THUMBNAIL_DIMENSION,
      })
    : null;
  const staticThumbnailFailed = Boolean(
    staticThumbnailSrc && failedStaticThumbnailSrc === staticThumbnailSrc,
  );
  const useStaticThumbnail = Boolean(staticThumbnailSrc && !staticThumbnailFailed);
  const shouldAnimate = isWindowActive && (autoplayGifs || hover || focus || ancestorPlaybackHover);
  const generatedPoster = useGeneratedStaticImagePoster({
    enabled: Boolean(
      originalSrc && previewMedia && !useStaticThumbnail && (!autoplayGifs || !isWindowActive),
    ),
    intrinsicHeight: STICKER_STATIC_THUMBNAIL_DIMENSION,
    intrinsicWidth: STICKER_STATIC_THUMBNAIL_DIMENSION,
    src: originalSrc ?? "",
  });

  if (!originalSrc) return <span className="text-muted-foreground">{body}</span>;
  if (!previewMedia) {
    return <FileMessage clientId={clientId} body={body || "Sticker"} url={url} size={null} previewMedia={false} />;
  }

  let displaySrc: string | null = null;
  if (shouldAnimate) {
    displaySrc = originalSrc;
  } else if (useStaticThumbnail) {
    displaySrc = staticThumbnailSrc;
  } else {
    displaySrc = generatedPoster.posterUrl;
  }
  const displayCanvasPoster = !shouldAnimate && !displaySrc ? generatedPoster.canvasPoster : null;

  let mediaContent = (
    <span
      aria-label={body}
      className="flex h-32 w-32 items-center justify-center rounded-lg bg-muted/60 text-xs text-muted-foreground"
      data-timeline-animated-placeholder={generatedPoster.failed ? "true" : undefined}
      role="img"
    >
      {generatedPoster.failed ? body : null}
    </span>
  );
  if (displaySrc) {
    mediaContent = (
      <img
        src={displaySrc}
        alt={body}
        className={STICKER_IMAGE_CLASS_NAME}
        loading="lazy"
        decoding="async"
        fetchPriority="low"
        onError={() => {
          if (!shouldAnimate && staticThumbnailSrc && displaySrc === staticThumbnailSrc) {
            setFailedStaticThumbnailSrc(staticThumbnailSrc);
          }
        }}
      />
    );
  } else if (displayCanvasPoster) {
    mediaContent = (
      <CanvasPosterImage
        alt={body}
        className="h-32 w-32"
        poster={displayCanvasPoster}
        style={STICKER_CANVAS_STYLE}
      />
    );
  }

  return (
    <span
      className="inline-block h-32 w-32 rounded-sm align-top focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      data-timeline-sticker="true"
      tabIndex={0}
      onMouseOver={(event) => {
        if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
        setHover(true);
      }}
      onMouseLeave={() => setHover(false)}
      onMouseOut={(event) => {
        if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
        const nextTarget = event.relatedTarget;
        if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
          setHover(false);
        }
      }}
      onPointerDownCapture={() => {
        pointerFocusRef.current = true;
      }}
      onPointerUpCapture={() => {
        pointerFocusRef.current = false;
      }}
      onPointerCancelCapture={() => {
        pointerFocusRef.current = false;
      }}
      onClickCapture={() => {
        pointerFocusRef.current = false;
      }}
      onFocusCapture={(event) => {
        if (pointerFocusRef.current || !event.currentTarget.contains(event.target)) {
          setFocus(false);
          return;
        }
        setFocus(true);
      }}
      onBlurCapture={(event) => {
        const nextTarget = event.relatedTarget;
        if (nextTarget instanceof Node && event.currentTarget.contains(nextTarget)) return;
        setFocus(false);
      }}
    >
      {mediaContent}
    </span>
  );
}
