import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FolderDown,
  FolderOpen,
  Loader2,
  Play,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  downloadFilenameExtension,
  sanitizeDownloadFilename,
} from "@/core/platform/media-downloads";
import { useWindowActive } from "@/hooks/use-window-active";
import {
  buildMediaThumbnailCacheUrl,
  buildTimelineImagePreviewCacheUrl,
  isMxcUrl,
  scopedMediaUrl,
} from "@/shared/media-thumbnail-cache-url";
import { normalizedMimeType } from "../../model/media-classification";
import { useAnimatedImagePlaybackHover } from "./animated-image-playback-context";
import { FileMessage } from "./file-message";
import { CanvasPosterImage, useGeneratedStaticImagePoster } from "./image-static-poster";
import {
  isSendQueueLocalMediaUrl,
  mayUnknownMediaAnimate,
} from "./media-classification";
import {
  MediaDownloadErrorNotice,
  MediaDownloadProgressBar,
} from "./media-download-actions";
import { getMediaDownloadDragProps } from "./media-download-drag";
import {
  describeMediaDownloadAction,
  describeMediaDownloadStatus,
} from "./media-download-ui";
import { useEncryptedThumbnailSourceToken } from "./media-preview-urls";
import { useEncryptedMediaObjectUrl } from "./use-encrypted-media-object-url";
import { useImageClipboardCopy } from "./use-image-clipboard-copy";
import { useMediaDownloadFileCopy } from "./use-media-download-file-copy";
import { useMediaDownload } from "./use-media-download";

const STICKER_STATIC_THUMBNAIL_DIMENSION = 256;
const STICKER_IMAGE_CLASS_NAME = "block h-32 w-32 object-contain";
const STICKER_CANVAS_STYLE: CSSProperties = {
  display: "block",
  height: "100%",
  width: "100%",
};

const STICKER_EXTENSION_BY_MIME: Readonly<Record<string, string>> = {
  "image/apng": ".png",
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "image/gif": ".gif",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/png": ".png",
  "image/svg+xml": ".svg",
  "image/tiff": ".tiff",
  "image/webp": ".webp",
};

const KNOWN_STICKER_IMAGE_EXTENSIONS = new Set([
  ".apng",
  ".avif",
  ".bmp",
  ".gif",
  ".jpeg",
  ".jpg",
  ".png",
  ".svg",
  ".tif",
  ".tiff",
  ".webp",
]);

export function buildStickerDownloadFilename(
  body: string,
  mimeType?: string | null,
): string {
  const trimmed = body.trim();
  const sanitizedBase = trimmed ? sanitizeDownloadFilename(trimmed) : "";
  let base = "sticker";
  if (sanitizedBase && (sanitizedBase !== "attachment" || trimmed.toLowerCase() === "attachment")) {
    base = sanitizedBase;
  }

  const existingExtension = downloadFilenameExtension(base).toLowerCase();
  if (KNOWN_STICKER_IMAGE_EXTENSIONS.has(existingExtension)) {
    return base;
  }

  const normalizedMime = normalizedMimeType(mimeType);
  const inferredExtension = normalizedMime ? STICKER_EXTENSION_BY_MIME[normalizedMime] : undefined;
  return inferredExtension ? sanitizeDownloadFilename(`${base}${inferredExtension}`) : base;
}

export interface StickerMessageProps {
  clientId?: string | null;
  body: string;
  url: string;
  sourceJson?: string | null;
  mimeType?: string | null;
  width?: number | null;
  height?: number | null;
  size?: number | null;
  thumbnailUrl?: string | null;
  thumbnailSourceJson?: string | null;
  thumbnailMimeType?: string | null;
  isAnimated?: boolean | null;
  previewMedia: boolean;
  autoplayGifs?: boolean;
}

export function StickerMessage({
  clientId,
  body,
  url,
  sourceJson,
  mimeType,
  width,
  height,
  size,
  thumbnailUrl,
  thumbnailSourceJson,
  thumbnailMimeType,
  isAnimated,
  previewMedia,
  autoplayGifs = false,
}: StickerMessageProps) {
  const { t } = useTranslation();
  const isWindowActive = useWindowActive();
  const ancestorPlaybackHover = useAnimatedImagePlaybackHover();
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const pointerFocusRef = useRef(false);
  const contextMenuOpenedByPointerRef = useRef(false);
  const [failedImageUrls, setFailedImageUrls] = useState<string[]>([]);
  const [encryptedOriginalActivated, setEncryptedOriginalActivated] = useState(false);

  const normalizedSourceJson = sourceJson?.trim() ? sourceJson : null;
  const normalizedThumbnailSourceJson = thumbnailSourceJson?.trim() ? thumbnailSourceJson : null;
  const localSendQueueUrl = !normalizedSourceJson && isSendQueueLocalMediaUrl(url);
  const scopedPlainUrl = !normalizedSourceJson && !localSendQueueUrl
    ? (scopedMediaUrl(clientId, url) ?? null)
    : null;
  const hasEncryptedSource = Boolean(clientId && normalizedSourceJson);
  const hasSource = hasEncryptedSource
    || Boolean(scopedPlainUrl)
    || Boolean(clientId && localSendQueueUrl);

  const filename = useMemo(
    () => buildStickerDownloadFilename(body, mimeType),
    [body, mimeType],
  );
  const download = useMediaDownload({
    clientId,
    filename,
    size: size ?? null,
    sourceJson: normalizedSourceJson,
    url: localSendQueueUrl ? "" : url,
  });
  const localImageUrl = download.downloadStatus.localUrl;
  const localImageFailed = Boolean(localImageUrl && failedImageUrls.includes(localImageUrl));
  const effectiveLocalImageUrl = localImageUrl && !localImageFailed ? localImageUrl : null;

  const stickerMayAnimate = isAnimated != null
    ? isAnimated
    : mayUnknownMediaAnimate(mimeType);
  const shouldAnimate = stickerMayAnimate
    && isWindowActive
    && (autoplayGifs || hover || focus || ancestorPlaybackHover);

  const canUseEncryptedMessageSource = Boolean(
    previewMedia
    && hasEncryptedSource
    && download.statusReady
    && !effectiveLocalImageUrl,
  );
  const encryptedThumbnailSourceInput = normalizedThumbnailSourceJson ?? normalizedSourceJson;
  const encryptedThumbnailMimeType = normalizedThumbnailSourceJson
    ? (thumbnailMimeType ?? mimeType)
    : mimeType;
  const encryptedThumbnailCacheEligible = Boolean(
    canUseEncryptedMessageSource
    && encryptedThumbnailSourceInput
    && (!stickerMayAnimate || !autoplayGifs || Boolean(normalizedThumbnailSourceJson)),
  );
  const encryptedThumbnailSource = useEncryptedThumbnailSourceToken({
    clientId,
    enabled: encryptedThumbnailCacheEligible,
    sourceJson: encryptedThumbnailSourceInput,
  });
  const encryptedThumbnailCachePending = encryptedThumbnailCacheEligible
    && (encryptedThumbnailSource.pending || (!encryptedThumbnailSource.token && !encryptedThumbnailSource.failed));

  const encryptedStaticThumbnailUrl = useMemo(() => {
    if (!encryptedThumbnailCacheEligible || !clientId || !encryptedThumbnailSource.token) {
      return null;
    }
    return buildMediaThumbnailCacheUrl({
      animated: false,
      clientId,
      encryptedSourceToken: encryptedThumbnailSource.token,
      height: STICKER_STATIC_THUMBNAIL_DIMENSION,
      method: "scale",
      mimeType: encryptedThumbnailMimeType,
      purpose: "timeline-image-preview",
      width: STICKER_STATIC_THUMBNAIL_DIMENSION,
    });
  }, [
    clientId,
    encryptedThumbnailCacheEligible,
    encryptedThumbnailMimeType,
    encryptedThumbnailSource.token,
  ]);
  const useCachedEncryptedThumbnail = Boolean(
    encryptedStaticThumbnailUrl && !failedImageUrls.includes(encryptedStaticThumbnailUrl),
  );

  const shouldLoadEncryptedOriginal = Boolean(
    canUseEncryptedMessageSource
    && normalizedSourceJson
    && (
      shouldAnimate
      || encryptedOriginalActivated
      || (
        !encryptedThumbnailCachePending
        && (!encryptedThumbnailCacheEligible || encryptedThumbnailSource.failed || !useCachedEncryptedThumbnail)
      )
    ),
  );
  const encryptedMedia = useEncryptedMediaObjectUrl(
    clientId,
    shouldLoadEncryptedOriginal ? normalizedSourceJson : null,
    mimeType,
  );

  useEffect(() => {
    setFailedImageUrls([]);
  }, [localImageUrl, normalizedSourceJson, normalizedThumbnailSourceJson, thumbnailUrl, url]);

  useEffect(() => {
    setEncryptedOriginalActivated(false);
  }, [clientId, normalizedSourceJson]);

  useEffect(() => {
    if (shouldAnimate && hasEncryptedSource && previewMedia) {
      setEncryptedOriginalActivated(true);
    }
  }, [hasEncryptedSource, previewMedia, shouldAnimate]);

  const plainStaticThumbnailUrl = useMemo(() => {
    if (!scopedPlainUrl || !previewMedia || !clientId || normalizedSourceJson) return null;
    const useExplicitPlainThumb = !normalizedThumbnailSourceJson && isMxcUrl(thumbnailUrl);
    const thumbSource = useExplicitPlainThumb ? thumbnailUrl : url;
    return buildTimelineImagePreviewCacheUrl({
      animated: false,
      clientId,
      height: STICKER_STATIC_THUMBNAIL_DIMENSION,
      method: "scale",
      mimeType: useExplicitPlainThumb ? thumbnailMimeType : mimeType,
      originalSource: url,
      source: thumbSource,
      width: STICKER_STATIC_THUMBNAIL_DIMENSION,
    });
  }, [
    clientId,
    mimeType,
    normalizedSourceJson,
    normalizedThumbnailSourceJson,
    previewMedia,
    scopedPlainUrl,
    thumbnailMimeType,
    thumbnailUrl,
    url,
  ]);

  let staticThumbnailUrl: string | null = null;
  if (!effectiveLocalImageUrl) {
    if (hasEncryptedSource) {
      staticThumbnailUrl = useCachedEncryptedThumbnail ? encryptedStaticThumbnailUrl : null;
    } else if (plainStaticThumbnailUrl && !failedImageUrls.includes(plainStaticThumbnailUrl)) {
      staticThumbnailUrl = plainStaticThumbnailUrl;
    }
  }

  let fullPlayableUrl: string | null = null;
  if (effectiveLocalImageUrl) {
    fullPlayableUrl = effectiveLocalImageUrl;
  } else if (hasEncryptedSource) {
    if (encryptedMedia.url && !failedImageUrls.includes(encryptedMedia.url)) {
      fullPlayableUrl = encryptedMedia.url;
    }
  } else if (scopedPlainUrl && !failedImageUrls.includes(scopedPlainUrl)) {
    fullPlayableUrl = scopedPlainUrl;
  }

  const posterEnabled = Boolean(
    previewMedia
    && stickerMayAnimate
    && !staticThumbnailUrl
    && !encryptedThumbnailCachePending
    && fullPlayableUrl
    && (!autoplayGifs || !isWindowActive),
  );
  const generatedPoster = useGeneratedStaticImagePoster({
    enabled: posterEnabled,
    intrinsicHeight: height ?? STICKER_STATIC_THUMBNAIL_DIMENSION,
    intrinsicWidth: width ?? STICKER_STATIC_THUMBNAIL_DIMENSION,
    src: fullPlayableUrl ?? "",
  });

  const copy = useImageClipboardCopy({
    clientId,
    loadedBlob: canUseEncryptedMessageSource && normalizedSourceJson ? encryptedMedia.blob : null,
    localMediaKey: download.mediaKey,
    localUrl: effectiveLocalImageUrl,
    mimeType,
    onLocalDownloadMissing: download.handleInvalidateDownloaded,
    sourceJson: normalizedSourceJson,
    url: localSendQueueUrl ? "" : url,
  });
  const fileCopy = useMediaDownloadFileCopy({ clientId, download });

  if (!hasSource) return <span className="text-muted-foreground">{body}</span>;
  if (!previewMedia) {
    return (
      <FileMessage
        clientId={clientId}
        body={filename}
        url={normalizedSourceJson ? "" : url}
        sourceJson={normalizedSourceJson}
        mimeType={mimeType}
        size={size ?? null}
        previewMedia={false}
      />
    );
  }

  const encryptedLoading = hasEncryptedSource && (
    !download.statusReady
    || (
      !effectiveLocalImageUrl
      && !useCachedEncryptedThumbnail
      && !fullPlayableUrl
      && (encryptedThumbnailCachePending || encryptedMedia.loading)
    )
  );
  if (localSendQueueUrl || encryptedLoading) {
    return (
      <span
        aria-label={body}
        className="inline-block h-32 w-32 animate-pulse rounded-lg bg-muted/60 align-top"
        data-timeline-media-placeholder="true"
        role="img"
      />
    );
  }

  if (
    hasEncryptedSource
    && !effectiveLocalImageUrl
    && !useCachedEncryptedThumbnail
    && encryptedMedia.error
  ) {
    return <span className="text-muted-foreground">{body}</span>;
  }

  let displaySrc: string | null = null;
  if (!stickerMayAnimate) {
    displaySrc = effectiveLocalImageUrl ?? staticThumbnailUrl ?? fullPlayableUrl;
  } else if (shouldAnimate) {
    displaySrc = fullPlayableUrl ?? (encryptedMedia.loading ? staticThumbnailUrl : null);
  } else if (staticThumbnailUrl) {
    displaySrc = staticThumbnailUrl;
  } else {
    displaySrc = generatedPoster.posterUrl;
  }
  const displayCanvasPoster = stickerMayAnimate && !shouldAnimate && !displaySrc
    ? generatedPoster.canvasPoster
    : null;

  if (!displaySrc && !displayCanvasPoster && !posterEnabled) {
    return <span className="text-muted-foreground">{body}</span>;
  }

  const resolvedFilename = download.downloadStatus.filename || filename;
  const downloadAction = describeMediaDownloadAction(download, resolvedFilename, t);
  const retryBlocked = (download.retryCountdownSeconds ?? 0) > 0;
  const primaryDownloadDisabled =
    download.isBusy
    || download.isDiscardingPartial
    || download.unavailable
    || ((downloadAction.isFailed || downloadAction.isResumable) && retryBlocked);
  const cancelLabel = t("downloads.actions.cancel", { defaultValue: "Cancel download" });
  const discardLabel = t("downloads.actions.discardPartial", { defaultValue: "Discard partial download" });
  const saveAsLabel = t("downloads.actions.saveAs", { defaultValue: "Save as…" });
  const showInFolderLabel = t("downloads.actions.showInFolder", { defaultValue: "Show in folder" });
  const canDiscardPartial = download.isResumable && !download.isDownloading && !download.unavailable;

  let DownloadActionIcon = Download;
  if (download.isDownloading) {
    DownloadActionIcon = Loader2;
  } else if (download.downloadStatus.downloaded) {
    DownloadActionIcon = downloadAction.reveal ? FolderOpen : ExternalLink;
  } else if (downloadAction.isResumable) {
    DownloadActionIcon = Play;
  } else if (downloadAction.isFailed) {
    DownloadActionIcon = RotateCcw;
  }

  const handlePrimaryDownloadClick = () => {
    if (downloadAction.isResumable) {
      download.handleResume();
    } else if (downloadAction.isFailed) {
      download.handleRetry();
    } else {
      download.handlePrimaryAction();
    }
  };

  let copyActionLabel: string = t("timeline.media.image.actions.copy", { defaultValue: "Copy image" });
  let CopyActionIcon = Copy;
  if (copy?.isCopying) {
    copyActionLabel = t("timeline.media.image.actions.copying", { defaultValue: "Copying image..." });
    CopyActionIcon = Loader2;
  } else if (copy?.copied) {
    copyActionLabel = t("common.status.copiedToClipboard", { defaultValue: "Copied to clipboard" });
    CopyActionIcon = Check;
  }
  const copyIconColorClassName = copy?.copied ? "text-emerald-500" : "";
  const copyIconSpinClassName = copy?.isCopying ? "animate-spin" : "";
  let copyFileLabel: string = t("downloads.actions.copyFile", { defaultValue: "Copy file" });
  let CopyFileIcon = Copy;
  if (fileCopy?.isCopying) {
    copyFileLabel = t("downloads.actions.copyingFile", { defaultValue: "Copying file..." });
    CopyFileIcon = Loader2;
  } else if (fileCopy?.copied) {
    copyFileLabel = t("common.status.copiedToClipboard", { defaultValue: "Copied to clipboard" });
    CopyFileIcon = Check;
  }
  let copyFileIconClassName: string | undefined;
  if (fileCopy?.isCopying) {
    copyFileIconClassName = "animate-spin";
  } else if (fileCopy?.copied) {
    copyFileIconClassName = "text-emerald-500";
  }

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
          setFailedImageUrls((current) => (
            current.includes(displaySrc) ? current : [...current, displaySrc]
          ));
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

  const dragProps = getMediaDownloadDragProps({ clientId, download });

  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <span
            className="inline-block h-32 w-32 rounded-sm align-top focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            data-timeline-sticker="true"
            tabIndex={0}
            {...dragProps}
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
            onContextMenuCapture={(event) => {
              pointerFocusRef.current = false;
              contextMenuOpenedByPointerRef.current = event.clientX !== 0 || event.clientY !== 0;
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
        </ContextMenuTrigger>
        <ContextMenuContent
          className="min-w-40"
          onCloseAutoFocus={(event) => {
            if (contextMenuOpenedByPointerRef.current) {
              event.preventDefault();
              contextMenuOpenedByPointerRef.current = false;
            }
          }}
        >
          {copy && (
            <ContextMenuItem
              disabled={copy.isCopying}
              onSelect={() => copy.handleCopy()}
              data-sticker-context-copy-action="true"
            >
              <CopyActionIcon
                className={copyIconSpinClassName || copyIconColorClassName || undefined}
                aria-hidden="true"
              />
              <span>{copyActionLabel}</span>
            </ContextMenuItem>
          )}
          {fileCopy && !download.isDownloading && (
            <ContextMenuItem
              disabled={fileCopy.isCopying || download.isBusy}
              onSelect={() => fileCopy.handleCopyFile()}
              data-sticker-context-copy-file-action="true"
            >
              <CopyFileIcon className={copyFileIconClassName} aria-hidden="true" />
              <span>{copyFileLabel}</span>
            </ContextMenuItem>
          )}
          <ContextMenuItem
            disabled={primaryDownloadDisabled}
            onSelect={handlePrimaryDownloadClick}
            data-sticker-download-action="true"
          >
            <DownloadActionIcon
              className={download.isDownloading ? "animate-spin" : undefined}
              aria-hidden="true"
            />
            <span>{downloadAction.actionLabel}</span>
          </ContextMenuItem>
          {download.isDownloading && (
            <ContextMenuItem
              disabled={!downloadAction.canCancel}
              onSelect={() => download.handleCancel()}
              data-sticker-context-cancel-action="true"
            >
              <X aria-hidden="true" />
              <span>{cancelLabel}</span>
            </ContextMenuItem>
          )}
          {canDiscardPartial && (
            <ContextMenuItem
              disabled={download.isBusy || download.isDiscardingPartial}
              onSelect={() => download.handleDiscardPartial()}
              data-sticker-context-discard-action="true"
            >
              <Trash2 aria-hidden="true" />
              <span>{discardLabel}</span>
            </ContextMenuItem>
          )}
          {!download.isDownloading && !download.unavailable && (
            <ContextMenuItem
              disabled={download.isBusy || download.isDiscardingPartial || retryBlocked}
              onSelect={() => download.handleSaveAs()}
              data-sticker-context-save-as-action="true"
            >
              <FolderDown aria-hidden="true" />
              <span>{saveAsLabel}</span>
            </ContextMenuItem>
          )}
          {downloadAction.showInFolder && (
            <ContextMenuItem
              onSelect={() => download.handleShowDownloaded()}
              data-sticker-show-in-folder="true"
            >
              <FolderOpen aria-hidden="true" />
              <span>{showInFolderLabel}</span>
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      </ContextMenu>
      {download.showProgress && (
        <div className="max-w-48 pt-1" data-sticker-download-progress="true">
          <MediaDownloadProgressBar download={download} />
          <p className="truncate pt-0.5 text-xs text-muted-foreground">
            {describeMediaDownloadStatus(download, t)}
          </p>
        </div>
      )}
      <MediaDownloadErrorNotice download={download} />
    </>
  );
}
