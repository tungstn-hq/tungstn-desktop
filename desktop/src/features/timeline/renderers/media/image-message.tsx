import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type Ref } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ContentFrame, ContentGutter, ContentGutterActions, ContentGutterBadge, ContentGutterText } from "@/components/ui/content-gutter";
import { ImageIcon, Maximize2 } from "lucide-react";
import { FileMessage } from "./file-message";
import { FocusAwareAnimatedImage } from "./focus-aware-animated-image";
import {
  MediaDownloadActions,
  MediaDownloadErrorNotice,
  MediaDownloadProgressBar,
} from "./media-download-actions";
import { getMediaDownloadDragProps } from "./media-download-drag";
import { describeMediaDownloadStatus } from "./media-download-ui";
import {
  getImageTypeLabel,
  isSendQueueLocalMediaUrl,
  shouldTreatImageAsAnimated,
} from "./media-classification";
import { formatFileSize } from "./media-format";
import { getInitialMediaBox } from "./media-layout";
import { MediaPlaceholder } from "./media-placeholder";
import {
  resolveCachedImagePreviewUrl,
  resolveImagePreviewDisplayUrl,
  useEncryptedThumbnailSourceToken,
} from "./media-preview-urls";
import { useEncryptedMediaObjectUrl } from "./use-encrypted-media-object-url";
import {
  useImageClipboardCopy,
  type OriginalImagePayload,
} from "./use-image-clipboard-copy";
import { useMediaDownload, type MediaDownloadController } from "./use-media-download";
import { SimpleTooltip } from "@/components/ui/tooltip";

const IMAGE_LINK_CLASS_NAME = "inline-flex items-center gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm text-primary hover:bg-muted";
const ALLOWED_EXTERNAL_PREVIEW_DATA_URL_PATTERN = /^data:image\/(?:gif|webp);base64,/i;
const PACKAGED_APP_ORIGIN = "tungstn-app://renderer";

export function isAllowedSameOriginBlobUrl(value: string): boolean {
  if (!value.startsWith("blob:")) return false;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "blob:") return false;

  const rest = value.slice("blob:".length);
  const currentOrigin = typeof window !== "undefined" ? window.location.origin : "";
  if (!currentOrigin) return false;
  if (currentOrigin === "null") {
    return rest.startsWith("null/") && parsed.origin === "null";
  }
  if (currentOrigin === PACKAGED_APP_ORIGIN) {
    if (!rest.startsWith(`${PACKAGED_APP_ORIGIN}/`) || rest.includes("\\")) return false;
    try {
      const inner = new URL(rest);
      return (
        inner.protocol === "tungstn-app:"
        && inner.host === "renderer"
        && !inner.username
        && !inner.password
        && !inner.port
      );
    } catch {
      return false;
    }
  }
  return parsed.origin === currentOrigin && rest.startsWith(`${currentOrigin}/`);
}

export function isAllowedExternalPreviewUrl(value: string | undefined): boolean {
  if (!value) return false;
  if (ALLOWED_EXTERNAL_PREVIEW_DATA_URL_PATTERN.test(value)) return true;
  return isAllowedSameOriginBlobUrl(value);
}

export function resolveExternalHttpUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function CollapsedImageMessage({
  clientId,
  filename,
  contentId,
  disclosureButtonRef,
  download,
  imageType,
  onExpand,
  sizeLabel,
}: {
  clientId?: string | null;
  filename: string;
  contentId: string;
  disclosureButtonRef?: Ref<HTMLButtonElement>;
  download?: MediaDownloadController;
  imageType: "GIF" | "WEBP" | null;
  onExpand: () => void;
  sizeLabel?: string;
}) {
  const { t } = useTranslation();
  const dragProps = getMediaDownloadDragProps({ clientId, download });

  return (
    <>
      <ContentFrame
        className="inline-block align-top"
        data-image-collapsed="true"
        {...dragProps}
      >
        <div id={contentId} hidden />
        <ContentGutter>
          <ImageIcon className="ml-2 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <ContentGutterText className="min-w-0 flex-1 truncate" title={filename}>
            {filename}
          </ContentGutterText>
          {sizeLabel && <ContentGutterText className="shrink-0">{sizeLabel}</ContentGutterText>}
          <ContentGutterActions>
            {imageType && <ContentGutterBadge>{imageType}</ContentGutterBadge>}
            {download && !download.unavailable && (
              <MediaDownloadActions
                clientId={clientId}
                download={download}
                filename={filename}
                size="icon-sm"
                actionDataAttributes={{ "data-image-collapsed-download-action": "true" }}
                cancelDataAttributes={{ "data-image-collapsed-cancel-action": "true" }}
                copyFileDataAttributes={{ "data-image-collapsed-copy-file": "true" }}
                discardDataAttributes={{ "data-image-collapsed-discard-action": "true" }}
                folderDataAttributes={{ "data-image-collapsed-show-in-folder": "true" }}
              />
            )}
            <SimpleTooltip content={t("timeline.media.image.actions.expand", { defaultValue: "Expand image" })}>
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="shrink-0"
                aria-label={t("timeline.media.image.actions.expand", { defaultValue: "Expand image" })}
                ref={disclosureButtonRef}
                aria-expanded={false}
                aria-controls={contentId}
                data-image-expand-action="true"
                onClick={onExpand}
              >
                <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="sr-only">{t("timeline.media.image.actions.expand", { defaultValue: "Expand image" })}</span>
              </Button>
            </SimpleTooltip>
          </ContentGutterActions>
        </ContentGutter>
        {download?.showProgress && (
          <div className="border-t border-border/60 px-3 py-1.5">
            <MediaDownloadProgressBar download={download} />
            <p className="truncate pt-0.5 text-xs text-muted-foreground">
              {describeMediaDownloadStatus(download, t)}
            </p>
          </div>
        )}
      </ContentFrame>
      {download && <MediaDownloadErrorNotice download={download} />}
    </>
  );
}

export function ImageMessage({
  autoplayGifs,
  collapseImagesByDefault = false,
  onCollapsedChange,
  body,
  clientId,
  url,
  externalPreviewData,
  loadOriginalImage,
  sourceJson,
  thumbnailUrl,
  mimeType,
  thumbnailMimeType,
  isAnimated,
  width,
  height,
  size,
  previewMedia,
}: {
  autoplayGifs: boolean;
  collapseImagesByDefault?: boolean;
  onCollapsedChange?: (collapsed: boolean) => void;
  body: string;
  clientId?: string | null;
  url: string;
  externalPreviewData?: string;
  loadOriginalImage?: () => Promise<OriginalImagePayload>;
  sourceJson?: string | null;
  thumbnailUrl?: string | null;
  mimeType?: string | null;
  thumbnailMimeType?: string | null;
  isAnimated?: boolean | null;
  blurhash?: string | null;
  width: number | null;
  height: number | null;
  size?: number | null;
  previewMedia: boolean;
}) {
  const { t } = useTranslation();
  const [failedImageUrls, setFailedImageUrls] = useState<string[]>([]);
  const [collapsed, setCollapsed] = useState(collapseImagesByDefault);
  const contentId = useId();
  const restoreDisclosureFocus = useRef(false);
  const disclosureButtonRef = useCallback((button: HTMLButtonElement | null) => {
    if (button && restoreDisclosureFocus.current) {
      restoreDisclosureFocus.current = false;
      button.focus({ preventScroll: true });
    }
  }, []);
  const toggleCollapsed = (next: boolean) => {
    restoreDisclosureFocus.current = true;
    setCollapsed(next);
    onCollapsedChange?.(next);
  };
  const collapseResetRef = useRef({ collapseImagesByDefault, sourceJson, url });
  const [viewerOpen, setViewerOpen] = useState(false);
  const filename = body.trim() || t("timeline.media.image.downloadName", { defaultValue: "image" });
  const sizeLabel = typeof size === "number" ? formatFileSize(size) : undefined;
  const download = useMediaDownload({ clientId, filename, size: size ?? null, sourceJson, url });
  const localImageUrl = download.downloadStatus.localUrl;
  const localImageFailed = Boolean(localImageUrl && failedImageUrls.includes(localImageUrl));
  const allowedExternalPreviewUrl = isAllowedExternalPreviewUrl(externalPreviewData)
    ? externalPreviewData ?? null
    : null;
  const canUseMessageSource = !previewMedia || (download.statusReady && (!localImageUrl || localImageFailed));
  const encryptedThumbnailCacheEligible = Boolean(
    previewMedia
    && clientId
    && sourceJson
    && !shouldTreatImageAsAnimated({ isAnimated, mimeType, url: url || filename }),
  );
  const encryptedThumbnailSource = useEncryptedThumbnailSourceToken({
    clientId,
    enabled: encryptedThumbnailCacheEligible,
    sourceJson,
  });
  const encryptedThumbnailCachePending = encryptedThumbnailCacheEligible
    && (encryptedThumbnailSource.pending || (!encryptedThumbnailSource.token && !encryptedThumbnailSource.failed));
  const cachedThumbnailUrl = useMemo(() => resolveCachedImagePreviewUrl({
    clientId,
    encryptedSourceToken: encryptedThumbnailSource.token,
    height,
    mimeType,
    previewMedia,
    size,
    sourceJson,
    thumbnailMimeType,
    thumbnailUrl,
    url,
    width,
  }), [
    clientId,
    encryptedThumbnailSource.token,
    height,
    mimeType,
    previewMedia,
    size,
    sourceJson,
    thumbnailMimeType,
    thumbnailUrl,
    url,
    width,
  ]);
  const { previewImageUrl, useCachedThumbnailPreview } = useMemo(
    () => resolveImagePreviewDisplayUrl({
      cachedThumbnailUrl,
      clientId,
      failedImageUrls,
      thumbnailUrl,
    }),
    [cachedThumbnailUrl, clientId, failedImageUrls, thumbnailUrl],
  );
  const encryptedMedia = useEncryptedMediaObjectUrl(
    clientId,
    previewMedia
    && canUseMessageSource
    && sourceJson
    && !encryptedThumbnailCachePending
    && (
      !encryptedThumbnailCacheEligible
      || encryptedThumbnailSource.failed
      || !useCachedThumbnailPreview
      || viewerOpen
    )
      ? sourceJson
      : null,
    mimeType,
  );
  const copy = useImageClipboardCopy({
    clientId,
    externalPreviewUrl: allowedExternalPreviewUrl,
    loadOriginalImage,
    loadedBlob: canUseMessageSource && sourceJson ? encryptedMedia.blob : null,
    localMediaKey: download.mediaKey,
    localUrl: localImageUrl && !localImageFailed ? localImageUrl : null,
    mimeType,
    onLocalDownloadMissing: download.handleInvalidateDownloaded,
    sourceJson,
    url,
  });
  let messageSourceUrl: string | null = null;
  if (canUseMessageSource) {
    if (sourceJson) messageSourceUrl = encryptedMedia.url;
    else if (isAllowedExternalPreviewUrl(externalPreviewData)) messageSourceUrl = externalPreviewData ?? null;
    else messageSourceUrl = scopedMediaUrl(clientId, url) ?? null;
  }
  const fullImageUrl = localImageUrl && !localImageFailed ? localImageUrl : messageSourceUrl;
  const cachedDisplayImageUrl = useCachedThumbnailPreview ? cachedThumbnailUrl : null;
  const displayImageUrl = fullImageUrl ?? cachedDisplayImageUrl;
  const imageDecodeFailed = Boolean(fullImageUrl && failedImageUrls.includes(fullImageUrl));

  useEffect(() => {
    setFailedImageUrls([]);
  }, [cachedThumbnailUrl, localImageUrl, sourceJson, url]);

  useEffect(() => {
    const previous = collapseResetRef.current;
    if (
      previous.collapseImagesByDefault === collapseImagesByDefault
      && previous.sourceJson === sourceJson
      && previous.url === url
    ) {
      return;
    }

    collapseResetRef.current = { collapseImagesByDefault, sourceJson, url };
    setCollapsed(collapseImagesByDefault);
  }, [collapseImagesByDefault, sourceJson, url]);

  if (previewMedia && collapsed && (url || sourceJson)) {
    return (
      <CollapsedImageMessage
        clientId={clientId}
        filename={filename}
        contentId={contentId}
        disclosureButtonRef={disclosureButtonRef}
        download={download}
        imageType={getImageTypeLabel(displayImageUrl ?? url, mimeType)}
        sizeLabel={sizeLabel}
        onExpand={() => toggleCollapsed(false)}
      />
    );
  }

  if (previewMedia && !sourceJson && isSendQueueLocalMediaUrl(url)) {
    const box = getInitialMediaBox(width, height);
    return (
      <MediaPlaceholder
        alt={body || t("timeline.media.image.loading", { defaultValue: "Loading image..." })}
        box={box}
      />
    );
  }
  if (previewMedia && !download.statusReady) {
    const box = getInitialMediaBox(width, height);
    return (
      <MediaPlaceholder
        alt={body || t("timeline.media.image.loading", { defaultValue: "Loading image..." })}
        box={box}
      />
    );
  }
  if (
    sourceJson
    && previewMedia
    && canUseMessageSource
    && !useCachedThumbnailPreview
    && (encryptedMedia.loading || encryptedThumbnailCachePending)
  ) {
    const box = getInitialMediaBox(width, height);
    return (
      <MediaPlaceholder
        alt={body || t("timeline.media.image.loading", { defaultValue: "Loading image..." })}
        box={box}
      />
    );
  }
  if (
    sourceJson
    && previewMedia
    && canUseMessageSource
    && !useCachedThumbnailPreview
    && encryptedMedia.error
  ) {
    return <p className="text-sm italic text-muted-foreground">{body}</p>;
  }
  if (!displayImageUrl) return <p className="text-sm italic text-muted-foreground">{body}</p>;
  if (imageDecodeFailed) {
    return (
      <FileMessage
        clientId={clientId}
        body={body || t("timeline.media.file.fallbackName", { defaultValue: "attachment" })}
        url={sourceJson ? "" : url}
        sourceJson={sourceJson}
        size={size ?? null}
        previewMedia={false}
      />
    );
  }
  if (!previewMedia) {
    return (
      <div className="pt-1">
        <a
          href={displayImageUrl}
          className={IMAGE_LINK_CLASS_NAME}
          target="_blank"
          rel="noopener noreferrer"
        >
          <ImageIcon className="h-4 w-4" aria-hidden="true" />
          <span className="truncate">{body || displayImageUrl}</span>
        </a>
      </div>
    );
  }

  return (
    <>
      <FocusAwareAnimatedImage
        clientId={clientId}
        contentId={contentId}
        disclosureButtonRef={disclosureButtonRef}
        autoplayGifs={autoplayGifs}
        collapsible
        src={displayImageUrl}
        thumbnailUrl={localImageUrl && !localImageFailed ? null : previewImageUrl}
        mimeType={mimeType}
        thumbnailMimeType={thumbnailMimeType}
        isAnimated={isAnimated}
        alt={body}
        sizeLabel={sizeLabel}
        className="rounded-lg"
        copy={copy}
        download={download}
        intrinsicWidth={width}
        intrinsicHeight={height}
        openUrl={!sourceJson && !localImageUrl ? resolveExternalHttpUrl(url) : null}
        onViewerOpenChange={setViewerOpen}
        onCollapse={() => toggleCollapsed(true)}
        onDecodeError={(failedUrl) => {
          setFailedImageUrls((current) => (
            current.includes(failedUrl) ? current : [...current, failedUrl]
          ));
        }}
      />
      {download.showProgress && (
        <div className="max-w-sm pt-1">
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
