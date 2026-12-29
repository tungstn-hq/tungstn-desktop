import { AppWindow, Monitor, RefreshCw, Volume2, VolumeX, Waves } from "lucide-react";
import { type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ChoiceCardButton } from "@/components/ui/choice-card-button";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { StatusPanel } from "@/components/ui/status-panel";
import { cn } from "@/lib/utils";
import { normalizeAudioDevicePreference } from "@/shared/audio-device-service";
import type { DisplayMediaSourceInfo } from "../media/screen-capture-platform";
import type { ScreenShareAudioMode } from "../state/voice-store";
import type { ScreenShareDialogController } from "./screen-share-dialog-state";
import { SimpleTooltip } from "@/components/ui/tooltip";

interface ScreenShareSourceSectionProps {
  controller: ScreenShareDialogController;
}

export function ScreenShareSourceSection({ controller }: ScreenShareSourceSectionProps) {
  const { t } = useTranslation();
  if (!controller.screenCapturePlatform?.usesCustomSourcePicker) return null;

  return (
    <div className="flex min-h-0 flex-col gap-3">
      <div className="flex shrink-0 items-center justify-between gap-3">
        <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("voice.screenShare.source.title", { defaultValue: "Source" })}
        </div>
        <SimpleTooltip content={t("voice.screenShare.source.refresh", { defaultValue: "Refresh sources" })}>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            disabled={controller.isLoadingDisplaySources || controller.isStarting}
            onClick={() => void controller.loadDisplaySources()}
            aria-label={t("voice.screenShare.source.refresh", { defaultValue: "Refresh sources" })}
          >
            <RefreshCw
              className={cn(
                "h-4 w-4",
                controller.isLoadingDisplaySources && "animate-spin",
              )}
              aria-hidden="true"
            />
          </Button>
        </SimpleTooltip>
      </div>
      <div
        role="group"
        aria-label={t("voice.screenShare.source.title", { defaultValue: "Source" })}
        aria-busy={controller.isLoadingDisplaySources}
        className={cn(
          "grid min-h-0 auto-rows-max grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-3 overflow-y-auto",
          controller.displaySources.length > 0 && "flex-1 p-1",
        )}
      >
        {controller.displaySources.map((source) => (
          <DisplaySourceButton
            key={source.id}
            source={source}
            selected={source.id === controller.displaySourceId}
            disabled={controller.isLoadingDisplaySources || controller.isStarting}
            onSelect={() => controller.setDisplaySourceId(source.id)}
          />
        ))}
      </div>
      {!controller.isLoadingDisplaySources && controller.displaySources.length === 0 && (
        <StatusPanel variant="warning">
          {t("voice.screenShare.source.empty", {
            defaultValue: "No screens or windows are available to share.",
          })}
        </StatusPanel>
      )}
    </div>
  );
}

interface ScreenShareAudioSectionProps {
  controller: ScreenShareDialogController;
}

export function ScreenShareAudioSection({ controller }: ScreenShareAudioSectionProps) {
  const { t } = useTranslation();

  return (
    <>
      <div>
        <div className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
          {t("voice.screenShare.audio.title", { defaultValue: "Audio" })}
        </div>
        <RadioGroup
          value={controller.audioMode}
          onValueChange={(value) =>
            controller.setAudioMode(value as ScreenShareAudioMode)
          }
          disabled={controller.isStarting}
          className="gap-2"
        >
          <AudioModeOption
            value="none"
            title={t("voice.screenShare.audio.modes.none.title", { defaultValue: "Video only" })}
            description={t("voice.screenShare.audio.modes.none.description", {
              defaultValue: "Do not send audio with this screen share.",
            })}
            icon={<VolumeX className="h-4 w-4" aria-hidden="true" />}
            selected={controller.audioMode === "none"}
            disabled={false}
          />
          <AudioModeOption
            value="system"
            title={t("voice.screenShare.audio.modes.system.title", { defaultValue: "Source audio" })}
            description={t("voice.screenShare.audio.modes.system.description", {
              defaultValue: "Capture audio from the selected window or screen when supported.",
            })}
            icon={<Volume2 className="h-4 w-4" aria-hidden="true" />}
            selected={controller.audioMode === "system"}
            disabled={false}
          />
          <AudioModeOption
            value="input"
            title={t("voice.screenShare.audio.modes.input.title", { defaultValue: "Input device" })}
            description={t("voice.screenShare.audio.modes.input.description", {
              defaultValue: "Send a microphone, capture card, or virtual audio device.",
            })}
            icon={<Waves className="h-4 w-4" aria-hidden="true" />}
            selected={controller.audioMode === "input"}
            disabled={false}
          />
          {controller.screenCapturePlatform?.supportsApplicationAudioSelection && (
            <AudioModeOption
              value="application"
              title={t("voice.screenShare.audio.modes.application.title", { defaultValue: "Application audio" })}
              description={t("voice.screenShare.audio.modes.application.description", {
                defaultValue: "Send audio from a selected application stream.",
              })}
              icon={<Volume2 className="h-4 w-4" aria-hidden="true" />}
              selected={controller.audioMode === "application"}
              disabled={controller.applicationAudioOptions.length === 0}
            />
          )}
        </RadioGroup>
      </div>

      {controller.audioMode === "input" && <AudioInputPanel controller={controller} />}
      {controller.audioMode === "system" && (
        <StatusPanel>
          {t("voice.screenShare.audio.systemDescription", {
            defaultValue: "Source audio depends on the selected source and platform support.",
          })}
        </StatusPanel>
      )}
      {controller.audioMode === "application" && <ApplicationAudioPanel controller={controller} />}
      {controller.audioDevices.error && controller.audioMode === "input" && (
        <StatusPanel variant="warning">{controller.audioDevices.error}</StatusPanel>
      )}
    </>
  );
}

function AudioInputPanel({ controller }: ScreenShareAudioSectionProps) {
  const { t } = useTranslation();

  return (
    <div className="space-y-3 rounded-lg border border-border/70 bg-muted/20 p-3">
      <div className="text-sm font-medium text-foreground">
        {t("voice.screenShare.audio.input.title", { defaultValue: "Audio input" })}
      </div>
      <Select
        value={normalizeAudioDevicePreference(controller.audioInputDeviceId)}
        onValueChange={controller.setAudioInputDeviceId}
        disabled={controller.audioDevices.isLoading || controller.isStarting}
      >
        <SelectTrigger className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent position="item-aligned">
          {controller.inputDeviceOptions.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!controller.audioDevices.hasDeviceLabels && (
        <StatusPanel
          action={
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={controller.audioDevices.isRequestingPermission}
              onClick={() => void controller.audioDevices.requestPermission()}
            >
              {controller.audioDevices.isRequestingPermission
                ? t("voice.screenShare.audio.permission.requesting", { defaultValue: "Requesting..." })
                : t("voice.screenShare.audio.permission.allow", { defaultValue: "Allow" })}
            </Button>
          }
        >
          {t("voice.screenShare.audio.permission.description", {
            defaultValue: "Device names are hidden until microphone access is allowed.",
          })}
        </StatusPanel>
      )}
    </div>
  );
}

function ApplicationAudioPanel({ controller }: ScreenShareAudioSectionProps) {
  const { t } = useTranslation();

  return (
    <div className="space-y-3 rounded-lg border border-border/70 bg-muted/20 p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="text-sm font-medium text-foreground">
          {t("voice.screenShare.audio.applicationStream.title", { defaultValue: "Application stream" })}
        </div>
        <SimpleTooltip content={t("voice.screenShare.audio.applicationStream.refresh", {
            defaultValue: "Refresh application audio streams",
          })}>
          <Button
            type="button"
            size="icon"
            variant="ghost"
            disabled={controller.isLoadingApplicationAudio || controller.isStarting}
            onClick={() => void controller.loadApplicationAudioStreams()}
            aria-label={t("voice.screenShare.audio.applicationStream.refresh", {
              defaultValue: "Refresh application audio streams",
            })}
          >
            <RefreshCw
              className={cn(
                "h-4 w-4",
                controller.isLoadingApplicationAudio && "animate-spin",
              )}
              aria-hidden="true"
            />
          </Button>
        </SimpleTooltip>
      </div>
      <Select
        value={controller.applicationAudioStreamId}
        onValueChange={controller.setApplicationAudioStreamId}
        disabled={
          controller.isLoadingApplicationAudio ||
          controller.isStarting ||
          controller.applicationAudioOptions.length === 0
        }
      >
        <SelectTrigger className="w-full">
          <SelectValue placeholder={t("voice.screenShare.audio.applicationStream.placeholder", {
            defaultValue: "Choose an audio stream",
          })} />
        </SelectTrigger>
        <SelectContent position="item-aligned">
          {controller.applicationAudioOptions.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {controller.applicationAudioError && (
        <StatusPanel variant="warning">
          {controller.applicationAudioError}
        </StatusPanel>
      )}
      {!controller.applicationAudioError &&
        !controller.isLoadingApplicationAudio &&
        controller.applicationAudioStreams.length === 0 && (
          <StatusPanel>
            {t("voice.screenShare.audio.applicationStream.empty", {
              defaultValue: "No application audio streams found.",
            })}
          </StatusPanel>
        )}
    </div>
  );
}

function AudioModeOption({
  value,
  title,
  description,
  icon,
  selected,
  disabled,
}: {
  value: ScreenShareAudioMode;
  title: string;
  description: string;
  icon: ReactNode;
  selected: boolean;
  disabled: boolean;
}) {
  const id = `screen-share-audio-${value}`;

  return (
    <label
      htmlFor={id}
      className={cn(
        "flex cursor-pointer gap-3 rounded-lg border bg-background/50 p-3 transition-none hover:border-primary/60",
        disabled && "cursor-not-allowed opacity-60 hover:border-border/70",
        selected
          ? "border-primary/70 bg-primary/10"
          : "border-border/70",
      )}
    >
      <RadioGroupItem
        id={id}
        value={value}
        disabled={disabled}
        className="mt-0.5"
      />
      <span className="min-w-0 space-y-1.5">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground">
          {icon}
          {title}
        </span>
        <span className="block text-xs leading-5 text-muted-foreground">
          {description}
        </span>
      </span>
    </label>
  );
}

function DisplaySourceButton({
  source,
  selected,
  disabled,
  onSelect,
}: {
  source: DisplayMediaSourceInfo;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  const Icon = source.kind === "screen" ? Monitor : AppWindow;
  return (
    <ChoiceCardButton
      disabled={disabled}
      selected={selected}
      title={source.name}
      onClick={onSelect}
      className={cn(
        "min-w-0 block overflow-hidden rounded-lg bg-background p-0 text-left",
        "hover:border-primary/60 disabled:cursor-not-allowed disabled:opacity-60",
        selected ? "border-primary bg-primary/10" : "border-border/70",
      )}
    >
      <span className="block aspect-video w-full bg-muted">
        {source.thumbnailDataUrl ? (
          <img
            src={source.thumbnailDataUrl}
            alt=""
            className="h-full w-full object-contain"
            draggable={false}
          />
        ) : (
          <span className="flex h-full w-full items-center justify-center text-muted-foreground">
            <Icon className="h-6 w-6" aria-hidden="true" />
          </span>
        )}
      </span>
      <span className="flex min-w-0 items-center gap-2 px-2 py-2 text-xs font-medium">
        {source.appIconDataUrl ? (
          <img
            src={source.appIconDataUrl}
            alt=""
            className="h-4 w-4 shrink-0 rounded-sm"
            draggable={false}
          />
        ) : (
          <Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
        )}
        <span className="min-w-0 truncate">{source.name}</span>
        {source.displayFrequency ? (
          <span className="ml-auto shrink-0 text-muted-foreground">
            {source.displayFrequency} Hz
          </span>
        ) : null}
      </span>
    </ChoiceCardButton>
  );
}
