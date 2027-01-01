import { useTranslation } from "react-i18next";
import { sanitizeDownloadFilename } from "@/core/platform/media-downloads";
import { AttachmentFilename } from "./attachment-filename";
import { Slider } from "@/components/ui/slider";
import { Button } from "@/components/ui/button";
import { AudioLines, Loader2, Pause, Play, Repeat } from "lucide-react";
import { isTrackerAudio } from "../../model/media-classification";
import { AudioVolumeControl } from "./audio-volume-control";
import { FileMessage } from "./file-message";
import { canNativeAudioPlay } from "./media-classification";
import { formatDurationSeconds } from "./media-duration";
import { formatFileSize } from "./media-format";
import {
  MediaDownloadActions,
  MediaDownloadErrorNotice,
  MediaDownloadProgressBar,
} from "./media-download-actions";
import { getMediaDownloadDragProps } from "./media-download-drag";
import { describeMediaDownloadStatus } from "./media-download-ui";
import { useNativeAudioMessagePlayer } from "./use-audio-message-player";
import { useTrackerAudioMessagePlayer } from "./use-tracker-audio-message-player";
import { SimpleTooltip } from "@/components/ui/tooltip";

const AUDIO_PLAYER_SHELL_CLASS_NAME = "inline-flex w-full min-w-[min(20rem,100%)] max-w-sm flex-col overflow-hidden rounded-lg border border-border bg-muted/50 px-3 py-2 text-sm text-foreground";
const AUDIO_PLAY_BUTTON_CLASS_NAME = "shrink-0 rounded-full disabled:cursor-wait";
const TRACKER_LOOP_BUTTON_CLASS_NAMES = {
  active: "h-5 shrink-0 gap-1 rounded-full px-1.5 text-xs leading-none disabled:cursor-wait",
  inactive: "h-5 shrink-0 gap-1 rounded-full px-1.5 text-xs leading-none text-muted-foreground disabled:cursor-wait",
};

function NativeAudioMessage({
  clientId,
  body,
  durationMs,
  sourceJson,
  size,
  url,
}: {
  clientId?: string | null;
  body: string;
  durationMs?: number | null;
  sourceJson?: string | null;
  size: number | null;
  url: string;
}) {
  const { t } = useTranslation();
  const filename = body.trim() || t("timeline.media.audio.fallbackName", { defaultValue: "Audio" });
  const player = useNativeAudioMessagePlayer({
    clientId,    durationMs,
    filename,
    size,
    sourceJson,
    url,
  });

  if (player.sourceUnavailable) {
    return <p className="text-sm italic text-muted-foreground"><AttachmentFilename filename={filename} /></p>;
  }

  const currentTimeLabel = formatDurationSeconds(player.sliderValue) ?? "0:00";
  const durationLabel = formatDurationSeconds(player.duration);
  const timeLabel = durationLabel ? `${currentTimeLabel} / ${durationLabel}` : currentTimeLabel;
  const dragProps = getMediaDownloadDragProps({ clientId, download: player.download });

  return (
    <div className="pt-1">
      <div className={AUDIO_PLAYER_SHELL_CLASS_NAME} data-audio-player-shell="native">
        <audio
          ref={player.audioRef}
          src={player.audioUrl ?? undefined}
          className="hidden"
          data-native-audio-preview="true"
          preload="none"
          onDurationChange={player.handleLoadedTime}
          onEnded={player.handleEnded}
          onError={player.handlePlaybackError}
          onLoadedMetadata={player.handleLoadedTime}
          onPause={player.handlePause}
          onPlay={player.handlePlay}
          onTimeUpdate={player.handleLoadedTime}
        />
        <div className="flex min-w-0 items-center gap-3 overflow-hidden" {...dragProps}>
          <Button
            type="button"
            variant="default"
            size="icon"
            className={AUDIO_PLAY_BUTTON_CLASS_NAME}
            disabled={player.isBusy}
            onClick={player.handleTogglePlayback}
          >
            {player.isBusy ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : player.isPlaying ? (
              <Pause className="size-6 shrink-0 fill-current" aria-hidden="true" />
            ) : (
              <Play className="ml-0.5 size-6 shrink-0 fill-current" aria-hidden="true" />
            )}
            <span className="sr-only">
              {player.isBusy
                ? t("timeline.media.audio.loadingAction", { defaultValue: "Loading" })
                : player.isPlaying
                  ? t("common.actions.pause", { defaultValue: "Pause" })
                  : t("common.actions.play", { defaultValue: "Play" })}
            </span>
          </Button>
          <span className="flex min-w-0 flex-1 flex-col py-0.5">
            <span className="flex min-w-0 items-center gap-2">
              <AttachmentFilename filename={filename} className="font-medium" />
              <span className="shrink-0 text-xs leading-4 tabular-nums text-muted-foreground">
                {timeLabel}
              </span>
            </span>
            <span className="flex min-w-0 items-center gap-1 overflow-hidden text-xs leading-4 text-muted-foreground">
              <AudioLines className="h-3.5 w-3.5 shrink-0 text-primary/80" aria-hidden="true" />
              <span className="truncate">
                {size != null ? formatFileSize(size) : t("timeline.media.audio.ready", { defaultValue: "Ready to play" })}
              </span>
            </span>
          </span>
          <MediaDownloadActions
            clientId={clientId}
            download={player.download}
            actionDataAttributes={{ "data-audio-download-action": "true" }}
            copyFileDataAttributes={{ "data-audio-copy-file": "true" }}
            folderDataAttributes={{ "data-audio-show-in-folder": "true" }}
          />
          <AudioVolumeControl
            effectiveVolume={player.effectiveVolume}
            volumeOpen={player.volumeOpen}
            onOpenChange={player.handleVolumeOpenChange}
            onTriggerClick={player.handleVolumeButtonClick}
            onVolumeChange={player.handleVolumeChange}
          />
        </div>
        <Slider
          aria-label={t("timeline.media.audio.seek", { defaultValue: "Seek audio" })}
          aria-valuetext={timeLabel}
          className="-mx-1 mt-2 w-auto"
          disabled={!player.canSeek}
          max={player.sliderMax}
          min={0}
          step={0.1}
          value={[player.sliderValue]}
          onValueChange={player.handleSeekChange}
        />
        {player.download.showProgress && (
          <div className="pt-1.5">
            <MediaDownloadProgressBar download={player.download} />
            <p className="pt-0.5 text-xs text-muted-foreground">
              {describeMediaDownloadStatus(player.download, t)}
            </p>
          </div>
        )}
      </div>
      {player.loadFailed && (
        <p className="pt-1 text-xs text-destructive">
          {t("timeline.media.audio.loadFailed", { defaultValue: "Audio failed to load." })}
        </p>
      )}
      <MediaDownloadErrorNotice download={player.download} />
    </div>
  );
}

function TrackerAudioMessage({
  clientId,
  body,
  sourceJson,
  size,
  url,
}: {
  clientId?: string | null;
  body: string;
  sourceJson?: string | null;
  size: number | null;
  url: string;
}) {
  const { t } = useTranslation();
  const filename = body.trim() || t("timeline.media.audio.fallbackName", { defaultValue: "Audio" });
  const player = useTrackerAudioMessagePlayer({
    clientId,    filename,
    size,
    sourceJson,
    url,
  });
  const durationLabel = formatDurationSeconds(player.duration);
  const title = player.metadata?.title?.trim();
  const moduleDetails = player.metadata?.tracker?.trim() || player.metadata?.type?.trim()
    || t("timeline.media.audio.trackerModule", { defaultValue: "Tracker module" });
  const positionLabel = formatDurationSeconds(player.displayPosition);
  const sliderValueText = durationLabel
    ? `${positionLabel ?? "0:00"} / ${durationLabel}`
    : (positionLabel ?? "0:00");
  const loopLabel = player.loopEnabled
    ? t("timeline.media.audio.loop.disable", { defaultValue: "Disable loop" })
    : t("timeline.media.audio.loop.enable", { defaultValue: "Enable loop" });
  const loopText = t("timeline.media.audio.loop.label", { defaultValue: "Loop" });
  const dragProps = getMediaDownloadDragProps({ clientId, download: player.download });

  return (
    <div className="pt-1">
      <div className={AUDIO_PLAYER_SHELL_CLASS_NAME} data-audio-player-shell="tracker">
        <div className="flex min-w-0 items-center gap-3 overflow-hidden" {...dragProps}>
          <Button
            type="button"
            variant="default"
            size="icon"
            className={AUDIO_PLAY_BUTTON_CLASS_NAME}
            disabled={player.isBusy}
            onClick={player.handleTogglePlayback}
          >
            {player.isBusy ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : player.isPlaying ? (
              <Pause className="size-6 shrink-0 fill-current" aria-hidden="true" />
            ) : (
              <Play className="ml-0.5 size-6 shrink-0 fill-current" aria-hidden="true" />
            )}
            <span className="sr-only">
              {player.isBusy
                ? t("timeline.media.audio.loadingAction", { defaultValue: "Loading" })
                : player.isPlaying
                  ? t("common.actions.pause", { defaultValue: "Pause" })
                  : t("common.actions.play", { defaultValue: "Play" })}
            </span>
          </Button>
          <span className="flex min-w-0 flex-1 flex-col py-0.5">
            <span className="flex min-w-0 items-center gap-2">
              {title ? <bdi className="truncate font-medium">{sanitizeDownloadFilename(title)}</bdi>
                : <AttachmentFilename filename={filename} className="font-medium" />}
              <span className="shrink-0 text-xs leading-4 tabular-nums text-muted-foreground">
                {sliderValueText}
              </span>
            </span>
            <span className="flex min-w-0 items-center gap-1 overflow-hidden text-xs leading-4 text-muted-foreground">
              <AudioLines className="h-3.5 w-3.5 shrink-0 text-primary/80" aria-hidden="true" />
              <span className="min-w-0 max-w-[13rem] truncate" title={moduleDetails}>{moduleDetails}</span>
              <span aria-hidden="true">·</span>
              <SimpleTooltip content={loopLabel}>
                <Button
                  type="button"
                  variant={player.loopEnabled ? "secondary" : "ghost"}
                  size="inline"
                  aria-label={loopLabel}
                  aria-pressed={player.loopEnabled}
                  className={player.loopEnabled
                    ? TRACKER_LOOP_BUTTON_CLASS_NAMES.active
                    : TRACKER_LOOP_BUTTON_CLASS_NAMES.inactive}
                  disabled={player.isBusy}
                  onClick={player.handleToggleLoop}
                >
                  <Repeat className="h-3 w-3" aria-hidden="true" />
                  <span>{loopText}</span>
                </Button>
              </SimpleTooltip>
              {size != null && <span aria-hidden="true">·</span>}
              {size != null && <span className="shrink-0">{formatFileSize(size)}</span>}
            </span>
          </span>
          <MediaDownloadActions
            clientId={clientId}
            download={player.download}
            actionDataAttributes={{ "data-tracker-audio-download-action": "true" }}
            copyFileDataAttributes={{ "data-tracker-audio-copy-file": "true" }}
            folderDataAttributes={{ "data-tracker-audio-show-in-folder": "true" }}
          />
          <AudioVolumeControl
            effectiveVolume={player.effectiveVolume}
            volumeOpen={player.volumeOpen}
            onOpenChange={player.handleVolumeOpenChange}
            onTriggerClick={player.handleVolumeButtonClick}
            onVolumeChange={player.handleVolumeChange}
            sliderDataAttributes={{ "data-tracker-audio-volume-slider": "true" }}
            triggerDataAttributes={{ "data-tracker-audio-volume-trigger": "true" }}
          />
        </div>
        <Slider
          aria-label={t("timeline.media.audio.seek", { defaultValue: "Seek audio" })}
          aria-valuetext={sliderValueText}
          className="-mx-1 mt-2 w-auto"
          data-tracker-audio-seek="true"
          disabled={!player.canSeek}
          max={player.sliderMax}
          min={0}
          step={0.1}
          value={[player.sliderValue]}
          onValueChange={player.handleSeekChange}
        />
        {player.download.showProgress && (
          <div className="pt-1.5">
            <MediaDownloadProgressBar download={player.download} />
            <p className="pt-0.5 text-xs text-muted-foreground">
              {describeMediaDownloadStatus(player.download, t)}
            </p>
          </div>
        )}
      </div>
      {player.loadFailed && (
        <p className="pt-1 text-xs text-destructive">
          {t("timeline.media.audio.trackerFailed", { defaultValue: "Tracker playback failed." })}
        </p>
      )}
      <MediaDownloadErrorNotice download={player.download} />
    </div>
  );
}

export function AudioMessage({
  clientId,
  body,
  durationMs,
  mimeType,
  size,
  sourceJson,
  url,
  previewMedia,
}: {
  clientId?: string | null;
  body: string;
  durationMs?: number | null;
  mimeType?: string | null;
  size?: number | null;
  sourceJson?: string | null;
  url: string;
  previewMedia: boolean;
}) {
  const { t } = useTranslation();
  const filename = sanitizeDownloadFilename(body.trim() || t("timeline.media.audio.fallbackName", { defaultValue: "Audio" }));

  if (!previewMedia) {
    return (
      <FileMessage
        clientId={clientId}
        body={filename}
        url={url}
        sourceJson={sourceJson}
        size={size ?? null}
        previewMedia={false}
        icon="audio"
      />
    );
  }

  if (isTrackerAudio(filename, mimeType)) {
    return (
      <TrackerAudioMessage
        clientId={clientId}
        body={filename}
        url={url}
        sourceJson={sourceJson}
        size={size ?? null}
      />
    );
  }

  if (!canNativeAudioPlay(filename, mimeType)) {
    return (
      <FileMessage
        clientId={clientId}
        body={filename}
        url={url}
        sourceJson={sourceJson}
        size={size ?? null}
        previewMedia={false}
        icon="audio"
      />
    );
  }

  return (
    <NativeAudioMessage
      clientId={clientId}
      body={filename}
      durationMs={durationMs}
      url={url}
      sourceJson={sourceJson}
      size={size ?? null}
    />
  );
}
