import {
  useEffect,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type ImgHTMLAttributes,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useWindowActive } from "@/hooks/use-window-active";
import {
  buildTimelineImagePreviewCacheUrl,
  scopedEmoticonUrl,
} from "@/shared/media-thumbnail-cache-url";
import { useAnimatedImagePlaybackHover } from "../../renderers/media/animated-image-playback-context";
import {
  CanvasPosterImage,
  useGeneratedStaticImagePoster,
} from "../../renderers/media/image-static-poster";
import { mayUnknownMediaAnimate } from "../../renderers/media/media-classification";
import { trackRoomEmoticonFailure, trackRoomEmoticonValidation } from "./emoticon-healing";

const DEFAULT_EMOTICON_STATIC_THUMBNAIL_SIZE = 128;

export interface TrackedRoomEmoticonImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> {
  clientId: string | null | undefined;
  roomId: string | null | undefined;
  emojiId: string | null | undefined;
  src: string;
  mimeType?: string | null;
  autoplayGifs?: boolean;
  forceAnimate?: boolean;
  staticThumbnailSize?: number;
  hasLocalVerifiedCopy?: boolean;
  hasActiveRepairRequest?: boolean;
  "data-mx-emoticon"?: string;
  "data-original-src"?: string;
}

export function TrackedRoomEmoticonImage({
  clientId,
  roomId,
  emojiId,
  src,
  mimeType = null,
  autoplayGifs,
  forceAnimate = false,
  staticThumbnailSize = DEFAULT_EMOTICON_STATIC_THUMBNAIL_SIZE,
  hasLocalVerifiedCopy = false,
  hasActiveRepairRequest = false,
  onLoad,
  onError,
  onMouseOver,
  onMouseOut,
  onMouseLeave,
  onFocus,
  onBlur,
  ...imgProps
}: TrackedRoomEmoticonImageProps) {
  const seenLoads = useRef(new Set<string>());
  const seenFailures = useRef(new Set<string>());
  const isWindowActive = useWindowActive();
  const ancestorPlaybackHover = useAnimatedImagePlaybackHover();
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [failedStaticThumbnailSrc, setFailedStaticThumbnailSrc] = useState<string | null>(null);

  const resolvedOriginalSrc = scopedEmoticonUrl(clientId, src);
  const observePlaybackPolicy = autoplayGifs !== undefined;
  const mayAnimate = observePlaybackPolicy && mayUnknownMediaAnimate(mimeType);
  const shouldAnimate = !mayAnimate
    || (isWindowActive && (Boolean(autoplayGifs) || hover || focus || forceAnimate || ancestorPlaybackHover));
  const staticThumbnailSrc = resolvedOriginalSrc && mayAnimate
    ? buildTimelineImagePreviewCacheUrl({
        animated: false,
        clientId,
        height: staticThumbnailSize,
        method: "scale",
        originalSource: src,
        source: src,
        width: staticThumbnailSize,
      })
    : null;
  const staticThumbnailFailed = Boolean(
    staticThumbnailSrc && failedStaticThumbnailSrc === staticThumbnailSrc,
  );
  const useStaticThumbnail = Boolean(staticThumbnailSrc && !staticThumbnailFailed);
  const generatedPoster = useGeneratedStaticImagePoster({
    enabled: Boolean(
      resolvedOriginalSrc && mayAnimate && !useStaticThumbnail && (!autoplayGifs || !isWindowActive),
    ),
    intrinsicHeight: staticThumbnailSize,
    intrinsicWidth: staticThumbnailSize,
    src: resolvedOriginalSrc ?? "",
  });

  useEffect(() => {
    if (!generatedPoster.posterUrl && !generatedPoster.canvasPoster) return;
    const loadKey = `${emojiId ?? "unknown"}:${src}`;
    if (seenLoads.current.has(loadKey)) return;
    seenLoads.current.add(loadKey);
    trackRoomEmoticonValidation({ clientId, roomId, emojiId, url: src });
  }, [clientId, emojiId, generatedPoster.canvasPoster, generatedPoster.posterUrl, roomId, src]);

  useEffect(() => {
    if (!generatedPoster.failed) return;
    const failureKey = `${emojiId ?? "unknown"}:${src}`;
    if (seenFailures.current.has(failureKey)) return;
    seenFailures.current.add(failureKey);
    trackRoomEmoticonFailure({
      clientId,
      roomId,
      emojiId,
      url: src,
      hasLocalVerifiedCopy,
      hasActiveRepairRequest,
    });
  }, [clientId, emojiId, generatedPoster.failed, hasActiveRepairRequest, hasLocalVerifiedCopy, roomId, src]);

  const handleMouseOver = (event: ReactMouseEvent<HTMLElement>) => {
    if (observePlaybackPolicy) setHover(true);
    onMouseOver?.(event as ReactMouseEvent<HTMLImageElement>);
  };
  const handleMouseLeave = (event: ReactMouseEvent<HTMLElement>) => {
    if (observePlaybackPolicy) setHover(false);
    onMouseLeave?.(event as ReactMouseEvent<HTMLImageElement>);
  };
  const handleMouseOut = (event: ReactMouseEvent<HTMLElement>) => {
    if (observePlaybackPolicy) {
      const nextTarget = event.relatedTarget;
      if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
        setHover(false);
      }
    }
    onMouseOut?.(event as ReactMouseEvent<HTMLImageElement>);
  };
  const handleFocus = (event: ReactFocusEvent<HTMLElement>) => {
    if (observePlaybackPolicy) setFocus(true);
    onFocus?.(event as ReactFocusEvent<HTMLImageElement>);
  };
  const handleBlur = (event: ReactFocusEvent<HTMLElement>) => {
    if (observePlaybackPolicy) setFocus(false);
    onBlur?.(event as ReactFocusEvent<HTMLImageElement>);
  };

  let displaySrc: string | undefined;
  if (shouldAnimate) {
    displaySrc = resolvedOriginalSrc;
  } else if (useStaticThumbnail && staticThumbnailSrc) {
    displaySrc = staticThumbnailSrc;
  } else if (generatedPoster.posterUrl) {
    displaySrc = generatedPoster.posterUrl;
  }

  const displayCanvasPoster = !shouldAnimate && !displaySrc ? generatedPoster.canvasPoster : null;
  const mxEmoticonAttr = imgProps["data-mx-emoticon"];
  const originalSrcAttr = imgProps["data-original-src"];

  if (!shouldAnimate && !displaySrc) {
    if (displayCanvasPoster) {
      return (
        <CanvasPosterImage
          alt={imgProps.alt ?? ""}
          className={imgProps.className ?? ""}
          poster={displayCanvasPoster}
          title={imgProps.title}
          data-mx-emoticon={mxEmoticonAttr}
          data-original-src={originalSrcAttr}
          onMouseOver={handleMouseOver}
          onMouseLeave={handleMouseLeave}
          onMouseOut={handleMouseOut}
          onFocus={handleFocus}
          onBlur={handleBlur}
        />
      );
    }

    return (
      <span
        role="img"
        aria-label={imgProps.alt}
        title={imgProps.title}
        className={imgProps.className}
        data-mx-emoticon={mxEmoticonAttr}
        data-original-src={originalSrcAttr}
        data-timeline-animated-placeholder={generatedPoster.failed ? "true" : undefined}
        onMouseOver={handleMouseOver}
        onMouseLeave={handleMouseLeave}
        onMouseOut={handleMouseOut}
        onFocus={handleFocus}
        onBlur={handleBlur}
      />
    );
  }

  return (
    <img
      {...imgProps}
      src={displaySrc}
      loading={imgProps.loading ?? "lazy"}
      decoding={imgProps.decoding ?? "async"}
      fetchPriority={imgProps.fetchPriority ?? "low"}
      onMouseOver={handleMouseOver}
      onMouseLeave={handleMouseLeave}
      onMouseOut={handleMouseOut}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onLoad={(event) => {
        onLoad?.(event);
        const loadKey = `${emojiId ?? "unknown"}:${src}`;
        if (seenLoads.current.has(loadKey)) return;
        seenLoads.current.add(loadKey);
        trackRoomEmoticonValidation({ clientId, roomId, emojiId, url: src });
      }}
      onError={(event) => {
        if (!shouldAnimate && staticThumbnailSrc && displaySrc === staticThumbnailSrc) {
          setFailedStaticThumbnailSrc(staticThumbnailSrc);
          return;
        }
        onError?.(event);
        const failureKey = `${emojiId ?? "unknown"}:${src}`;
        if (seenFailures.current.has(failureKey)) return;
        seenFailures.current.add(failureKey);
        trackRoomEmoticonFailure({
          clientId,
          roomId,
          emojiId,
          url: src,
          hasLocalVerifiedCopy,
          hasActiveRepairRequest,
        });
      }}
    />
  );
}
