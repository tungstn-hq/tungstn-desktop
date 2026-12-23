import type { TFunction } from "i18next";
import { HeadphoneOff, MicOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { VoiceParticipantLiveMediaKind } from "../model/voice-participant-status";

export const VoiceMutedIcon = MicOff;
export const VoiceDeafenedIcon = HeadphoneOff;

export type VoiceParticipantStatusIndicatorSize = "xs" | "sm" | "md";

const ICON_SIZE_CLASS: Record<VoiceParticipantStatusIndicatorSize, string> = {
  xs: "h-2.5 w-2.5",
  sm: "h-3 w-3",
  md: "h-3.5 w-3.5",
};

function liveMediaLabel(
  kind: VoiceParticipantLiveMediaKind | null | undefined,
  t: TFunction,
): string {
  if (kind === "screen_share") {
    return t("voice.participants.status.screenShare", {
      defaultValue: "Sharing screen",
    });
  }
  if (kind === "camera") {
    return t("voice.participants.status.camera", {
      defaultValue: "Camera on",
    });
  }
  return t("voice.participants.status.video", {
    defaultValue: "Sharing video",
  });
}

function MaybeTooltip({
  enabled,
  content,
  children,
}: {
  enabled: boolean;
  content: string;
  children: React.ReactElement;
}) {
  if (!enabled) return children;
  return (
    <SimpleTooltip content={content} side="top">
      {children}
    </SimpleTooltip>
  );
}

export interface VoiceParticipantLiveBadgeProps {
  liveMediaKind?: VoiceParticipantLiveMediaKind | null;
  withTooltip?: boolean;
  className?: string;
}

export function VoiceParticipantLiveBadge({
  liveMediaKind = null,
  withTooltip = true,
  className,
}: VoiceParticipantLiveBadgeProps) {
  const { t } = useTranslation();
  const liveLabel = liveMediaLabel(liveMediaKind, t);

  return (
    <MaybeTooltip enabled={withTooltip} content={liveLabel}>
      <span
        data-slot="voice-participant-live"
        role="img"
        aria-label={liveLabel}
        className={cn(
          "inline-flex h-4 shrink-0 items-center justify-center rounded-full bg-destructive px-1.5 text-[10px] font-bold uppercase leading-none tracking-wider text-destructive-foreground",
          className,
        )}
      >
        {t("voice.participants.liveBadge", { defaultValue: "LIVE" })}
      </span>
    </MaybeTooltip>
  );
}

export interface VoiceParticipantStatusIndicatorsProps {
  isMuted: boolean;
  isLocallyMuted?: boolean;
  isDeafened: boolean;
  isLive?: boolean;
  liveMediaKind?: VoiceParticipantLiveMediaKind | null;
  size?: VoiceParticipantStatusIndicatorSize;
  showLiveBadge?: boolean;
  withTooltips?: boolean;
  className?: string;
}

export function VoiceParticipantStatusIndicators({
  isMuted,
  isLocallyMuted = false,
  isDeafened,
  isLive = false,
  liveMediaKind = null,
  size = "md",
  showLiveBadge = true,
  withTooltips = true,
  className,
}: VoiceParticipantStatusIndicatorsProps) {
  const { t } = useTranslation();
  const showRemoteMuted = isMuted;
  const showLocalMuted = !isMuted && isLocallyMuted;
  const showMuted = showRemoteMuted || showLocalMuted;
  const showDeafened = isDeafened;
  const showLive = showLiveBadge && isLive;
  if (!showMuted && !showDeafened && !showLive) return null;

  const iconClassName = ICON_SIZE_CLASS[size];
  const mutedLabel = showLocalMuted
    ? t("voice.participants.status.locallyMuted", {
        defaultValue: "Locally muted",
      })
    : t("voice.participants.status.muted", {
        defaultValue: "Muted",
      });
  const deafenedLabel = t("voice.participants.status.deafened", {
    defaultValue: "Deafened",
  });

  return (
    <span
      data-slot="voice-participant-status"
      className={cn("inline-flex shrink-0 items-center gap-1.5", className)}
    >
      {showMuted && (
        <MaybeTooltip enabled={withTooltips} content={mutedLabel}>
          <span
            data-slot="voice-participant-muted"
            data-mute-scope={showLocalMuted ? "local" : "remote"}
            role="img"
            aria-label={mutedLabel}
            className={cn(
              "inline-flex shrink-0 items-center",
              showLocalMuted ? "text-muted-foreground" : "text-destructive",
            )}
          >
            <VoiceMutedIcon className={iconClassName} aria-hidden="true" />
          </span>
        </MaybeTooltip>
      )}
      {showDeafened && (
        <MaybeTooltip enabled={withTooltips} content={deafenedLabel}>
          <span
            data-slot="voice-participant-deafened"
            role="img"
            aria-label={deafenedLabel}
            className="inline-flex shrink-0 items-center text-destructive"
          >
            <VoiceDeafenedIcon className={iconClassName} aria-hidden="true" />
          </span>
        </MaybeTooltip>
      )}
      {showLive && (
        <VoiceParticipantLiveBadge
          liveMediaKind={liveMediaKind}
          withTooltip={withTooltips}
        />
      )}
    </span>
  );
}
