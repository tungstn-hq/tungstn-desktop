import {
  Camera,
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
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import { usePreferredAudioOutput } from "./audio-output";
import { FileMessage } from "./file-message";
import { MediaActionButton } from "./media-action-button";
import { isSendQueueLocalMediaUrl } from "./media-classification";
import {
  getInitialMediaBox,
  getMediaFrameStyle,
} from "./media-layout";
import { MediaPlaceholder } from "./media-placeholder";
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
import { resolveOriginalVideoUrl } from "./media-preview-urls";
import { useEncryptedMediaObjectUrl } from "./use-encrypted-media-object-url";
import { useMediaDownloadFileCopy } from "./use-media-download-file-copy";
import { useMediaDownload } from "./use-media-download";
import { useVideoFrameClipboardCopy } from "./use-video-frame-clipboard-copy";

export function VideoMessage({
  body,
  clientId,
  mimeType,
  sourceJson,
  size,
  url,
  thumbnailUrl,
  width,
  height,
  previewMedia,
}: {
  body: string;
  clientId?: string | null;
  mimeType?: string | null;
  sourceJson?: string | null;
  size?: number | null;
  url: string;
  thumbnailUrl?: string | null;
  width: number | null;
  height: number | null;
  previewMedia: boolean;
}) {
  const { t } = useTranslation();
  const [failedPlaybackUrl, setFailedPlaybackUrl] = useState<string | null>(null);
  const [loadedFrameUrl, setLoadedFrameUrl] = useState<string | null>(null);
  const preferredAudioRef = usePreferredAudioOutput<HTMLVideoElement>();
  const videoElementRef = useRef<HTMLVideoElement | null>(null);
  const contextMenuOpenedByPointerRef = useRef(false);
  const videoRef = useCallback((element: HTMLVideoElement | null) => {
    videoElementRef.current = element;
    preferredAudioRef(element);
  }, [preferredAudioRef]);
  const getVideoElement = useCallback(() => videoElementRef.current, []);
  const filename = body.trim() || t("timeline.media.video.fallbackName", { defaultValue: "Video" });
  const download = useMediaDownload({ clientId, filename, size: size ?? null, sourceJson, url });
  const localVideoUrl = download.downloadStatus.localUrl;
  const encryptedVideo = useEncryptedMediaObjectUrl(
    clientId,
    previewMedia && sourceJson && download.statusReady && !localVideoUrl ? sourceJson : null,
    mimeType,
  );
  const remoteVideoUrl = resolveOriginalVideoUrl({
    clientId,
    downloadStatusReady: download.statusReady,
    isLocalSendQueueUrl: isSendQueueLocalMediaUrl(url),
    mimeType,
    sourceJson,
    url,
  });
  const effectiveUrl = localVideoUrl ?? (sourceJson ? encryptedVideo.url : remoteVideoUrl);
  const posterUrl = localVideoUrl ? undefined : scopedMediaUrl(clientId, thumbnailUrl);
  const frameReady = Boolean(effectiveUrl && loadedFrameUrl === effectiveUrl);
  const frameCopy = useVideoFrameClipboardCopy({
    clientId,
    effectiveUrl,
    frameReady,
    getVideoElement,
    thumbnailUrl,
  });
  const fileCopy = useMediaDownloadFileCopy({ clientId, download });

  if (!sourceJson && !url) return <p className="text-sm italic text-muted-foreground">{body}</p>;
  if (!previewMedia) {
    return (
      <FileMessage
        clientId={clientId}
        body={filename}
        url={url}
        sourceJson={sourceJson}
        size={size ?? null}
        previewMedia={false}
      />
    );
  }

  if (!sourceJson && isSendQueueLocalMediaUrl(url)) {
    const box = getInitialMediaBox(width, height);
    return (
      <MediaPlaceholder
        alt={body || t("timeline.media.video.fallbackName", { defaultValue: "Video" })}
        box={box}
      />
    );
  }

  if (!download.statusReady) {
    const box = getInitialMediaBox(width, height);
    return (
      <MediaPlaceholder
        alt={body || t("timeline.media.video.fallbackName", { defaultValue: "Video" })}
        box={box}
      />
    );
  }

  if (sourceJson && encryptedVideo.loading) {
    const box = getInitialMediaBox(width, height);
    return (
      <MediaPlaceholder
        alt={body || t("timeline.media.video.fallbackName", { defaultValue: "Video" })}
        box={box}
      />
    );
  }

  if (sourceJson && encryptedVideo.error) {
    return (
      <FileMessage
        clientId={clientId}
        body={filename}
        url={url}
        sourceJson={sourceJson}
        size={size ?? null}
        previewMedia={false}
      />
    );
  }

  if (!effectiveUrl || failedPlaybackUrl === effectiveUrl) {
    return (
      <FileMessage
        clientId={clientId}
        body={filename}
        url={url}
        sourceJson={sourceJson}
        mimeType={mimeType}
        size={size ?? null}
        previewMedia={false}
      />
    );
  }

  const box = getInitialMediaBox(width, height);
  const overlayClassName = download.isDownloading || download.isResumable || frameCopy?.isCopying
    ? "pointer-events-auto absolute right-2 top-2 flex gap-1 opacity-100"
    : "pointer-events-none absolute right-2 top-2 flex gap-1 opacity-0 transition-none group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100";
  const dragProps = getMediaDownloadDragProps({ clientId, download });

  let copyFrameLabel: string = t("timeline.media.video.actions.copyFrame", { defaultValue: "Copy frame" });
  let CopyFrameIcon = Camera;
  if (frameCopy?.isCopying) {
    copyFrameLabel = t("timeline.media.video.actions.copyingFrame", { defaultValue: "Copying frame..." });
    CopyFrameIcon = Loader2;
  } else if (frameCopy?.copied) {
    copyFrameLabel = t("common.status.copiedToClipboard", { defaultValue: "Copied to clipboard" });
    CopyFrameIcon = Check;
  }
  const copyFrameIconClassName = cn(
    "h-4 w-4",
    frameCopy?.isCopying && "animate-spin",
    frameCopy?.copied && "text-emerald-500",
  );
  let copyFrameContextIconClassName: string | undefined;
  if (frameCopy?.isCopying) {
    copyFrameContextIconClassName = "animate-spin";
  } else if (frameCopy?.copied) {
    copyFrameContextIconClassName = "text-emerald-500";
  }

  let copyFileLabel: string = t("downloads.actions.copyFile", { defaultValue: "Copy file" });
  let CopyFileIcon = Copy;
  if (fileCopy?.isCopying) {
    copyFileLabel = t("downloads.actions.copyingFile", { defaultValue: "Copying file..." });
    CopyFileIcon = Loader2;
  } else if (fileCopy?.copied) {
    copyFileLabel = t("common.status.copiedToClipboard", { defaultValue: "Copied to clipboard" });
    CopyFileIcon = Check;
  }
  let copyFileContextIconClassName: string | undefined;
  if (fileCopy?.isCopying) {
    copyFileContextIconClassName = "animate-spin";
  } else if (fileCopy?.copied) {
    copyFileContextIconClassName = "text-emerald-500";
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

  return (
    <div className="max-w-full pt-1">
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            className="group relative max-w-full"
            style={getMediaFrameStyle(box)}
            onContextMenuCapture={(event) => {
              contextMenuOpenedByPointerRef.current = event.clientX !== 0 || event.clientY !== 0;
            }}
            {...dragProps}
          >
            <video
              ref={videoRef}
              controls
              src={effectiveUrl}
              poster={posterUrl}
              width={box.w}
              height={box.h}
              className="block h-full w-full rounded-lg object-contain"
              preload="none"
              onLoadedData={(event) => {
                const video = event.currentTarget;
                if (
                  effectiveUrl
                  && video.readyState >= 2
                  && video.videoWidth > 0
                  && video.videoHeight > 0
                ) {
                  setLoadedFrameUrl(effectiveUrl);
                }
              }}
              onError={() => {
                if (effectiveUrl) setFailedPlaybackUrl(effectiveUrl);
              }}
            />
            <div className={overlayClassName}>
              {frameCopy && (
                <SimpleTooltip content={copyFrameLabel}>
                  <MediaActionButton
                    aria-label={copyFrameLabel}
                    className="bg-card text-card-foreground shadow-lg"
                    data-video-copy-frame="true"
                    disabled={frameCopy.isCopying}
                    onClick={(event) => {
                      event.stopPropagation();
                      frameCopy.handleCopyFrame();
                    }}
                  >
                    <CopyFrameIcon className={copyFrameIconClassName} aria-hidden="true" />
                  </MediaActionButton>
                </SimpleTooltip>
              )}
              <MediaDownloadActions
                clientId={clientId}
                download={download}
                filename={filename}
                buttonClassName="bg-card text-card-foreground shadow-lg"
                actionDataAttributes={{ "data-video-download-action": "true" }}
                copyFileDataAttributes={{ "data-video-copy-file": "true" }}
                folderDataAttributes={{ "data-video-show-in-folder": "true" }}
              />
            </div>
          </div>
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
          {frameCopy && (
            <ContextMenuItem
              disabled={frameCopy.isCopying}
              onSelect={() => frameCopy.handleCopyFrame()}
              data-video-context-copy-frame-action="true"
            >
              <CopyFrameIcon className={copyFrameContextIconClassName} aria-hidden="true" />
              <span>{copyFrameLabel}</span>
            </ContextMenuItem>
          )}
          {fileCopy && !download.isDownloading && (
            <ContextMenuItem
              disabled={fileCopy.isCopying || download.isBusy}
              onSelect={() => fileCopy.handleCopyFile()}
              data-video-context-copy-file-action="true"
            >
              <CopyFileIcon className={copyFileContextIconClassName} aria-hidden="true" />
              <span>{copyFileLabel}</span>
            </ContextMenuItem>
          )}
          <ContextMenuItem
            disabled={primaryDownloadDisabled}
            onSelect={handlePrimaryDownloadClick}
            data-video-context-download-action="true"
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
              data-video-context-cancel-action="true"
            >
              <X aria-hidden="true" />
              <span>{cancelLabel}</span>
            </ContextMenuItem>
          )}
          {canDiscardPartial && (
            <ContextMenuItem
              disabled={download.isBusy || download.isDiscardingPartial}
              onSelect={() => download.handleDiscardPartial()}
              data-video-context-discard-action="true"
            >
              <Trash2 aria-hidden="true" />
              <span>{discardLabel}</span>
            </ContextMenuItem>
          )}
          {!download.isDownloading && !download.unavailable && (
            <ContextMenuItem
              disabled={download.isBusy || download.isDiscardingPartial || retryBlocked}
              onSelect={() => download.handleSaveAs()}
              data-video-context-save-as-action="true"
            >
              <FolderDown aria-hidden="true" />
              <span>{saveAsLabel}</span>
            </ContextMenuItem>
          )}
          {downloadAction.showInFolder && (
            <ContextMenuItem
              onSelect={() => download.handleShowDownloaded()}
              data-video-context-show-in-folder="true"
            >
              <FolderOpen aria-hidden="true" />
              <span>{showInFolderLabel}</span>
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      </ContextMenu>
      {download.showProgress && (
        <div className="max-w-sm pt-1">
          <MediaDownloadProgressBar download={download} />
          <p className="truncate pt-0.5 text-xs text-muted-foreground">
            {describeMediaDownloadStatus(download, t)}
          </p>
        </div>
      )}
      <MediaDownloadErrorNotice download={download} />
    </div>
  );
}
