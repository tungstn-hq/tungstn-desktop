import { useState } from "react";
import { scopedMediaUrl } from "@/shared/media-thumbnail-cache-url";
import { useTranslation } from "react-i18next";
import { usePreferredAudioOutput } from "./audio-output";
import { FileMessage } from "./file-message";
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
import { describeMediaDownloadStatus } from "./media-download-ui";
import { resolveOriginalVideoUrl } from "./media-preview-urls";
import { useEncryptedMediaObjectUrl } from "./use-encrypted-media-object-url";
import { useMediaDownload } from "./use-media-download";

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
  const videoRef = usePreferredAudioOutput<HTMLVideoElement>();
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
  const overlayClassName = download.isDownloading || download.isResumable
    ? "pointer-events-auto absolute right-2 top-3 flex gap-1 opacity-100"
    : "pointer-events-none absolute right-2 top-3 flex gap-1 opacity-0 transition-none group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100";
  const dragProps = getMediaDownloadDragProps({ clientId, download });

  return (
    <div className="group relative max-w-full pt-1" style={getMediaFrameStyle(box)} {...dragProps}>
      <video
        ref={videoRef}
        controls
        src={effectiveUrl}
        poster={posterUrl}
        width={box.w}
        height={box.h}
        className="block h-full w-full rounded-lg object-contain"
        preload="none"
        onError={() => {
          if (effectiveUrl) setFailedPlaybackUrl(effectiveUrl);
        }}
      />
      <div className={overlayClassName}>
        <MediaDownloadActions
          download={download}
          filename={filename}
          buttonClassName="bg-card text-card-foreground shadow-lg"
          actionDataAttributes={{ "data-video-download-action": "true" }}
          folderDataAttributes={{ "data-video-show-in-folder": "true" }}
        />
      </div>
      {download.showProgress && (
        <div className="pt-1">
          <MediaDownloadProgressBar download={download} />
          <p className="pt-0.5 text-xs text-muted-foreground">
            {describeMediaDownloadStatus(download, t)}
          </p>
        </div>
      )}
      <MediaDownloadErrorNotice download={download} />
    </div>
  );
}
