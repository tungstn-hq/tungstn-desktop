import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Ref,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ContentGutter, ContentGutterActions, ContentGutterBadge, ContentGutterText } from "@/components/ui/content-gutter";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { openExternalUrl } from "@/core/platform/external";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FolderDown,
  FolderOpen,
  ImageIcon,
  Loader2,
  Minimize2,
  Play,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import {
  getImageTypeLabel,
  mayThumbnailAnimate,
  shouldTreatImageAsAnimated,
} from "./media-classification";
import {
  MediaDownloadActions,
  MediaDownloadErrorNotice,
  MediaDownloadProgressBar,
} from "./media-download-actions";
import { getMediaDownloadDragProps } from "./media-download-drag";
import {
  describeMediaDownloadAction,
  describeMediaDownloadStatus,
} from "./media-download-ui";
import {
  getInitialMediaBox,
  getIntrinsicMediaFrameStyle,
} from "./media-layout";
import type { ImageClipboardCopyController } from "./use-image-clipboard-copy";
import { useMediaDownloadFileCopy } from "./use-media-download-file-copy";
import type { MediaDownloadController } from "./use-media-download";
import { useWindowActive } from "@/hooks/use-window-active";
import {
  CanvasPosterImage,
  useGeneratedStaticImagePoster,
} from "./image-static-poster";
import { useAnimatedImagePlaybackHover } from "./animated-image-playback-context";
import { SimpleTooltip } from "@/components/ui/tooltip";

const IMAGE_FRAME_CLASS_NAME = "relative max-w-full overflow-hidden rounded-lg after:pointer-events-none after:absolute after:inset-0 after:rounded-lg after:border after:border-border/60 after:transition-opacity";
const IMAGE_GUTTER_CLASS_NAME = "absolute inset-x-0 bottom-0 bg-muted text-foreground transition-opacity";
const IMAGE_GUTTER_VISIBLE_CLASS_NAME = `${IMAGE_GUTTER_CLASS_NAME} opacity-100`;
const IMAGE_GUTTER_HIDDEN_CLASS_NAME = `${IMAGE_GUTTER_CLASS_NAME} pointer-events-none opacity-0`;
const PAUSED_GIF_BADGE_CLASS_NAME = "pointer-events-none absolute top-2 left-2 select-none rounded-md border border-border/50 bg-background/70 px-1.5 py-0.5 text-[10px] font-semibold leading-none tracking-wider text-foreground/80 shadow-xs backdrop-blur-sm transition-opacity";
const PAUSED_GIF_BADGE_VISIBLE_CLASS_NAME = `${PAUSED_GIF_BADGE_CLASS_NAME} opacity-100`;
const PAUSED_GIF_BADGE_HIDDEN_CLASS_NAME = `${PAUSED_GIF_BADGE_CLASS_NAME} opacity-0`;
const IMAGE_INLINE_ACTIONS_CLASS_NAME = "absolute top-2 right-2 z-10 flex items-center gap-0.5 rounded-md border border-border/60 bg-background/85 p-0.5 shadow-sm backdrop-blur-sm transition-opacity";
const IMAGE_INLINE_ACTIONS_VISIBLE_CLASS_NAME = `${IMAGE_INLINE_ACTIONS_CLASS_NAME} pointer-events-auto opacity-100`;
const IMAGE_INLINE_ACTIONS_HIDDEN_CLASS_NAME = `${IMAGE_INLINE_ACTIONS_CLASS_NAME} pointer-events-none opacity-0`;
const IMAGE_PREVIEW_DIALOG_CLASS_NAME = "group/preview flex h-[96vh] max-h-[96vh] w-[96vw] max-w-[96vw] select-none items-center justify-center overflow-hidden border-0 bg-transparent p-6 shadow-none duration-300 ease-out data-[state=closed]:slide-out-to-bottom-2 data-[state=open]:slide-in-from-bottom-2";
const IMAGE_PREVIEW_FOOTER_CLASS_NAME = "absolute bottom-5 left-1/2 flex max-w-[90vw] -translate-x-1/2 flex-col items-center gap-2";
const IMAGE_PREVIEW_ACTIONS_HIDDEN_CLASS_NAME = "pointer-events-none flex flex-wrap items-center justify-center gap-2 opacity-0 group-hover/preview:pointer-events-auto group-hover/preview:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100";
const IMAGE_PREVIEW_ACTIONS_VISIBLE_CLASS_NAME = "pointer-events-auto flex flex-wrap items-center justify-center gap-2 opacity-100";
const IMAGE_PREVIEW_STATUS_CARD_CLASS_NAME = "pointer-events-auto w-72 max-w-[90vw] rounded-lg border border-border/60 bg-card/95 px-3 py-2 text-card-foreground shadow-lg backdrop-blur-sm";
const IMAGE_PREVIEW_ACTION_BUTTON_CLASS_NAME = "bg-card text-card-foreground shadow-lg h-auto rounded-full px-3 py-1.5 text-xs font-medium";

export function FocusAwareAnimatedImage({
  autoplayGifs,
  clientId,
  contentId,
  disclosureButtonRef,
  alt,
  sizeLabel,
  className,
  collapsible = false,
  copy,
  download,
  openUrl,
  src,
  thumbnailUrl,
  mimeType,
  thumbnailMimeType,
  isAnimated,
  intrinsicWidth,
  intrinsicHeight,
  onViewerOpenChange,
  onCollapse,
  onDecodeError,
}: {
  autoplayGifs: boolean;
  clientId?: string | null;
  contentId?: string;
  disclosureButtonRef?: Ref<HTMLButtonElement>;
  alt: string;
  sizeLabel?: string;
  className: string;
  collapsible?: boolean;
  src: string;
  thumbnailUrl?: string | null;
  mimeType?: string | null;
  thumbnailMimeType?: string | null;
  isAnimated?: boolean | null;
  intrinsicWidth?: number | null;
  intrinsicHeight?: number | null;
  copy?: ImageClipboardCopyController;
  download: MediaDownloadController;
  openUrl?: string | null;
  onViewerOpenChange?: (open: boolean) => void;
  onCollapse?: () => void;
  onDecodeError: (failedUrl: string) => void;
}) {
  const { t } = useTranslation();
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const pointerFocusRef = useRef(false);
  const contextMenuOpenedByPointerRef = useRef(false);
  const viewerOpenedByPointerRef = useRef(false);

  const mediaBox = useMemo(
    () => getInitialMediaBox(intrinsicWidth, intrinsicHeight),
    [intrinsicWidth, intrinsicHeight],
  );

  const isActive = useWindowActive();
  const imageType = useMemo(() => getImageTypeLabel(src, mimeType), [mimeType, src]);
  const animatedImage = shouldTreatImageAsAnimated({ isAnimated, mimeType, url: src });
  const thumbnailMayAnimate = thumbnailUrl
    ? (
        thumbnailUrl === src
        || mayThumbnailAnimate({ mimeType: thumbnailMimeType, url: thumbnailUrl })
      )
    : false;
  const staticThumbnailUrl = thumbnailUrl && thumbnailUrl !== src && !thumbnailMayAnimate
    ? thumbnailUrl
    : null;
  const generatedPoster = useGeneratedStaticImagePoster({
    enabled: animatedImage && !staticThumbnailUrl,
    intrinsicHeight,
    intrinsicWidth,
    src,
  });
  const staticPosterUrl = animatedImage
    ? (staticThumbnailUrl ?? generatedPoster.posterUrl)
    : (thumbnailUrl || src);
  const hoverOrFocus = hover || focus;
  const ancestorPlaybackHover = useAnimatedImagePlaybackHover();
  const shouldShowAnimatedSource =
    animatedImage && isActive && (autoplayGifs || hoverOrFocus || ancestorPlaybackHover);
  const displaySrc = shouldShowAnimatedSource ? src : staticPosterUrl;
  const displayCanvasPoster = !shouldShowAnimatedSource ? generatedPoster.canvasPoster : null;
  const imageGutterClassName = hoverOrFocus
    ? IMAGE_GUTTER_VISIBLE_CLASS_NAME
    : IMAGE_GUTTER_HIDDEN_CLASS_NAME;

  const frameStyle = getIntrinsicMediaFrameStyle(mediaBox);
  const mediaStyle: CSSProperties = {
    display: "block",
    height: "100%",
    maxWidth: "100%",
    width: "auto",
  };

  const downloadFilename = download.downloadStatus.filename ?? "";
  const downloadAction = describeMediaDownloadAction(download, downloadFilename, t);
  const downloadStatusLabel = describeMediaDownloadStatus(download, t);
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
  const openInBrowserLabel = t("timeline.media.actions.openInBrowser", { defaultValue: "Open in browser" });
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
  const showInlineDownloadActions = Boolean(download && !download.unavailable);
  const inlineActionsVisible = hoverOrFocus || download.isDownloading || download.isResumable;
  const imageInlineActionsClassName = inlineActionsVisible
    ? IMAGE_INLINE_ACTIONS_VISIBLE_CLASS_NAME
    : IMAGE_INLINE_ACTIONS_HIDDEN_CLASS_NAME;
  const previewActionsClassName = download.showProgress || download.downloadFailed || download.isResumable
    ? IMAGE_PREVIEW_ACTIONS_VISIBLE_CLASS_NAME
    : IMAGE_PREVIEW_ACTIONS_HIDDEN_CLASS_NAME;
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
  const fileCopy = useMediaDownloadFileCopy({ clientId, download });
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
  const showGifBadge = animatedImage && !shouldShowAnimatedSource;
  const showPausedGifBadge = showGifBadge && !hoverOrFocus;
  const pausedGifBadgeLabel = imageType ?? "GIF";
  const pausedGifBadgeClassName = showPausedGifBadge
    ? PAUSED_GIF_BADGE_VISIBLE_CLASS_NAME
    : PAUSED_GIF_BADGE_HIDDEN_CLASS_NAME;
  let imageTypeBadge: "GIF" | "WEBP" | null = null;
  if (hoverOrFocus) {
    imageTypeBadge = imageType;
    if (!imageTypeBadge && showGifBadge) imageTypeBadge = "GIF";
  }

  let imageContent = (
    <span
      aria-label={alt}
      className="flex h-full w-full items-center justify-center rounded-lg bg-muted/60 text-muted-foreground"
      data-timeline-animated-placeholder={generatedPoster.failed ? "true" : undefined}
      role="img"
    >
      {generatedPoster.failed && <ImageIcon className="h-8 w-8 opacity-70" aria-hidden="true" />}
    </span>
  );
  if (displaySrc) {
    imageContent = (
      <img
        src={displaySrc}
        alt={alt}
        loading="lazy"
        decoding="async"
        fetchPriority="low"
        className={`object-contain ${className}`}
        style={mediaStyle}
        onError={() => onDecodeError(displaySrc)}
      />
    );
  } else if (displayCanvasPoster) {
    imageContent = (
      <CanvasPosterImage
        alt={alt}
        className={className}
        poster={displayCanvasPoster}
        style={mediaStyle}
      />
    );
  }

  const handleViewerOpenChange = useCallback((open: boolean) => {
    setViewerOpen(open);
    onViewerOpenChange?.(open);
  }, [onViewerOpenChange]);
  const dragProps = getMediaDownloadDragProps({ clientId, download });

  return (
    <Dialog open={viewerOpen} onOpenChange={handleViewerOpenChange}>
      <ContextMenu>
        <div
          className={`${IMAGE_FRAME_CLASS_NAME} ${hoverOrFocus ? "after:opacity-100" : "after:opacity-0"}`}
          style={frameStyle}
          {...dragProps}
          onMouseOver={(event) => {
            if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
            setHover(true);
          }}
          onMouseLeave={() => setHover(false)}
          onMouseOut={(event) => {
            if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
            const nextTarget = event.relatedTarget;
            if (nextTarget instanceof Node && !event.currentTarget.contains(nextTarget)) {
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
          <ContextMenuTrigger asChild>
            <SimpleTooltip content={t("timeline.media.image.actions.view", { defaultValue: "View image" })}>
              <Button
                type="button"
                variant="ghost"
                id={contentId}
                onClick={(event) => {
                  viewerOpenedByPointerRef.current = event.detail > 0;
                  handleViewerOpenChange(true);
                }}
                className="relative block h-full max-w-full cursor-pointer overflow-hidden rounded-lg p-0 text-left"
                aria-label={t("timeline.media.image.actions.view", { defaultValue: "View image" })}
              >
                {imageContent}
              </Button>
            </SimpleTooltip>
          </ContextMenuTrigger>
          {animatedImage && (
            <span
              aria-hidden="true"
              className={pausedGifBadgeClassName}
              data-state={showPausedGifBadge ? "visible" : "hidden"}
              data-timeline-paused-gif-badge="true"
            >
              {pausedGifBadgeLabel}
            </span>
          )}
          {showInlineDownloadActions && (
            <div
              className={imageInlineActionsClassName}
              data-image-inline-actions="true"
              data-state={inlineActionsVisible ? "visible" : "hidden"}
            >
              <MediaDownloadActions
                className="gap-0.5"
                download={download}
                filename={downloadFilename}
                size="icon-sm"
                showSaveAs={false}
                buttonClassName="text-foreground/85 hover:text-foreground"
                actionDataAttributes={{ "data-image-inline-download-action": "true" }}
                cancelDataAttributes={{ "data-image-inline-cancel-action": "true" }}
                discardDataAttributes={{ "data-image-inline-discard-action": "true" }}
                folderDataAttributes={{ "data-image-inline-show-in-folder": "true" }}
              />
            </div>
          )}
          <div className={imageGutterClassName} data-image-gutter="true">
            <ContentGutter separator className="flex-nowrap">
              <ImageIcon className="ml-2 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <ContentGutterText className="min-w-0 flex-1 truncate" title={alt}>
                {alt}
              </ContentGutterText>
              {sizeLabel && <ContentGutterText className="shrink-0">{sizeLabel}</ContentGutterText>}
              <ContentGutterActions>
                {imageTypeBadge && (
                  <ContentGutterBadge
                    data-timeline-gif-badge={imageTypeBadge === "GIF" ? "true" : undefined}
                    data-timeline-image-type-badge="true"
                  >
                    {imageTypeBadge}
                  </ContentGutterBadge>
                )}
                {copy && (
                  <SimpleTooltip content={copyActionLabel}>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      className="shrink-0"
                      disabled={copy.isCopying}
                      aria-label={copyActionLabel}
                      data-image-copy-action="true"
                      onClick={(event) => {
                        event.stopPropagation();
                        copy.handleCopy();
                      }}
                    >
                      <CopyActionIcon
                        className={`h-3.5 w-3.5 ${copyIconSpinClassName} ${copyIconColorClassName}`.trim()}
                        aria-hidden="true"
                      />
                      <span className="sr-only">{copyActionLabel}</span>
                    </Button>
                  </SimpleTooltip>
                )}
                {collapsible && (
                  <SimpleTooltip content={t("timeline.media.image.actions.collapse", { defaultValue: "Collapse image" })}>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      className="shrink-0"
                      aria-label={t("timeline.media.image.actions.collapse", { defaultValue: "Collapse image" })}
                      ref={disclosureButtonRef}
                      aria-expanded
                      aria-controls={contentId}
                      data-image-collapse-action="true"
                      onClick={(event) => {
                        event.stopPropagation();
                        onCollapse?.();
                      }}
                    >
                      <Minimize2 className="h-3.5 w-3.5" aria-hidden="true" />
                      <span className="sr-only">{t("timeline.media.image.actions.collapse", { defaultValue: "Collapse image" })}</span>
                    </Button>
                  </SimpleTooltip>
                )}
              </ContentGutterActions>
            </ContentGutter>
          </div>
        </div>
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
              data-image-context-copy-action="true"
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
              data-image-context-copy-file-action="true"
            >
              <CopyFileIcon className={copyFileIconClassName} aria-hidden="true" />
              <span>{copyFileLabel}</span>
            </ContextMenuItem>
          )}
          <ContextMenuItem
            disabled={primaryDownloadDisabled}
            onSelect={handlePrimaryDownloadClick}
            data-image-download-action="true"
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
              data-image-context-cancel-action="true"
            >
              <X aria-hidden="true" />
              <span>{cancelLabel}</span>
            </ContextMenuItem>
          )}
          {canDiscardPartial && (
            <ContextMenuItem
              disabled={download.isBusy || download.isDiscardingPartial}
              onSelect={() => download.handleDiscardPartial()}
              data-image-context-discard-action="true"
            >
              <Trash2 aria-hidden="true" />
              <span>{discardLabel}</span>
            </ContextMenuItem>
          )}
          {!download.isDownloading && !download.unavailable && (
            <ContextMenuItem
              disabled={download.isBusy || download.isDiscardingPartial || retryBlocked}
              onSelect={() => download.handleSaveAs()}
              data-image-context-save-as-action="true"
            >
              <FolderDown aria-hidden="true" />
              <span>{saveAsLabel}</span>
            </ContextMenuItem>
          )}
          {downloadAction.showInFolder && (
            <ContextMenuItem
              onSelect={() => download.handleShowDownloaded()}
              data-image-show-in-folder="true"
            >
              <FolderOpen aria-hidden="true" />
              <span>{showInFolderLabel}</span>
            </ContextMenuItem>
          )}
          {openUrl && (
            <ContextMenuItem
              onSelect={() => openExternalUrl(openUrl)}
              data-image-open-external-action="true"
            >
              <ExternalLink aria-hidden="true" />
              <span>{openInBrowserLabel}</span>
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      </ContextMenu>
      <DialogContent
        onCloseAutoFocus={(event) => {
          if (viewerOpenedByPointerRef.current) {
            event.preventDefault();
            viewerOpenedByPointerRef.current = false;
          }
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget) setViewerOpen(false);
        }}
        className={IMAGE_PREVIEW_DIALOG_CLASS_NAME}
      >
        <DialogTitle className="sr-only">
          {alt || t("timeline.media.image.previewTitle", { defaultValue: "Image preview" })}
        </DialogTitle>
        <img
          src={src}
          alt={alt}
          className="pointer-events-auto max-h-[88vh] max-w-[90vw] select-none rounded-md object-contain shadow-2xl"
          draggable={false}
        />
        <div className={IMAGE_PREVIEW_FOOTER_CLASS_NAME}>
          {download.showProgress && (
            <div className={IMAGE_PREVIEW_STATUS_CARD_CLASS_NAME} data-image-preview-progress="true">
              <MediaDownloadProgressBar download={download} />
              <p className="truncate pt-1 text-center text-xs text-muted-foreground">
                {downloadStatusLabel}
              </p>
            </div>
          )}
          {download.downloadFailed && (
            <div className={IMAGE_PREVIEW_STATUS_CARD_CLASS_NAME} data-image-preview-error="true">
              <MediaDownloadErrorNotice
                className="justify-center pt-0"
                download={download}
              />
            </div>
          )}
          <div className={previewActionsClassName}>
            {copy && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={IMAGE_PREVIEW_ACTION_BUTTON_CLASS_NAME}
                disabled={copy.isCopying}
                data-image-preview-copy-action="true"
                onClick={copy.handleCopy}
              >
                <CopyActionIcon
                  className={`h-4 w-4 ${copyIconSpinClassName} ${copyIconColorClassName}`.trim()}
                  aria-hidden="true"
                />
                {copyActionLabel}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={IMAGE_PREVIEW_ACTION_BUTTON_CLASS_NAME}
              disabled={primaryDownloadDisabled}
              data-image-preview-download-action="true"
              onClick={handlePrimaryDownloadClick}
            >
              <DownloadActionIcon
                className={download.isDownloading ? "h-4 w-4 animate-spin" : "h-4 w-4"}
                aria-hidden="true"
              />
              {downloadAction.actionLabel}
            </Button>
            {download.isDownloading && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={IMAGE_PREVIEW_ACTION_BUTTON_CLASS_NAME}
                disabled={!downloadAction.canCancel}
                data-image-preview-cancel-action="true"
                onClick={download.handleCancel}
              >
                <X className="h-4 w-4" aria-hidden="true" />
                {cancelLabel}
              </Button>
            )}
            {canDiscardPartial && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={IMAGE_PREVIEW_ACTION_BUTTON_CLASS_NAME}
                disabled={download.isBusy || download.isDiscardingPartial}
                data-image-preview-discard-action="true"
                onClick={download.handleDiscardPartial}
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                {discardLabel}
              </Button>
            )}
            {!download.isDownloading && !download.unavailable && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={IMAGE_PREVIEW_ACTION_BUTTON_CLASS_NAME}
                disabled={download.isBusy || download.isDiscardingPartial || retryBlocked}
                data-image-preview-save-as-action="true"
                onClick={download.handleSaveAs}
              >
                <FolderDown className="h-4 w-4" aria-hidden="true" />
                {saveAsLabel}
              </Button>
            )}
            {downloadAction.showInFolder && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={IMAGE_PREVIEW_ACTION_BUTTON_CLASS_NAME}
                data-image-preview-show-in-folder="true"
                onClick={download.handleShowDownloaded}
              >
                <FolderOpen className="h-4 w-4" aria-hidden="true" />
                {showInFolderLabel}
              </Button>
            )}
            {openUrl && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={IMAGE_PREVIEW_ACTION_BUTTON_CLASS_NAME}
                data-image-preview-open-external-action="true"
                onClick={() => openExternalUrl(openUrl)}
              >
                <ExternalLink className="h-4 w-4" aria-hidden="true" />
                {openInBrowserLabel}
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
