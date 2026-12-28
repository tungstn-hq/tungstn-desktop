import { useUserContextMenu } from "@/components/user-context-menu";
import type { MouseEvent } from "react";
import { EyeOff, ScreenShare } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { AvatarSize } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { SoundboardAvatarToast } from "@/features/soundboard";
import { colorFor } from "@/shared/user-presentation";
import type { VoiceParticipantLiveMediaKind } from "../model/voice-participant-status";
import { useVoiceStore, type VoiceVideoPublication } from "../state/voice-store";
import { ParticipantVideo } from "./participant-video";
import { StreamAudioControls } from "./stream-audio-controls";
import type { TileData } from "./voice-room-participant-model";
import { StopWatchingIcon } from "./voice-room-stream-icons";
import { VoiceParticipantAvatar } from "./voice-participant-avatar";
import {
    VoiceParticipantLiveBadge,
    VoiceParticipantStatusIndicators,
} from "./voice-participant-status-indicators";
import {
    selectNativeParticipantIdentitiesSpeaking,
    useNativeMediaRuntimeStore,
} from "../state/native-media-runtime-store";
import { applyRemoteParticipantAudioPreference } from "../media/remote-audio-playback";
import {
    DEFAULT_REMOTE_PARTICIPANT_AUDIO_PREFERENCE,
    selectRemoteParticipantAudioPreference,
    selectRemoteParticipantCaptureAudioPreference,
    useRemoteParticipantAudioPreferenceStore,
} from "../state/remote-participant-audio-preferences";
import { SimpleTooltip } from "@/components/ui/tooltip";

function resolveTileLiveMediaKind(
    liveMediaKind: VoiceParticipantLiveMediaKind | null,
    videoSource: VoiceVideoPublication["source"] | null,
): VoiceParticipantLiveMediaKind | null {
    if (liveMediaKind) return liveMediaKind;
    if (videoSource === "screen_share") return "screen_share";
    if (videoSource === "camera") return "camera";
    return null;
}

interface ParticipantTileProps extends TileData {
    avatarSize: AvatarSize;
    showVideoDebugOverlay: boolean;
    showStopWatchingOverlay?: boolean;
    avoidStageControlOverlay?: boolean;
    hasStageMediaError?: boolean;
    onClick: () => void;
}

export function ParticipantTile({
    clientId,
    participantIdentity,
    participantIdentities,
    nativeSessionId,
    voiceSessionId,
    roomId,
    userId,
    displayName,
    avatarUrl,
    isSpeaking,
    isLocal,
    isMuted,
    isDeafened,
    liveMediaKind,
    hasCaptureAudio,
    videoPublication,
    videoTrack,
    audioTracks,
    shouldAskToWatchStream,
    canStopWatchingStream,
    onWatchStream,
    onStopWatchingStream,
    avatarSize,
    showVideoDebugOverlay,
    showStopWatchingOverlay = false,
    avoidStageControlOverlay = false,
    hasStageMediaError = false,
    onClick,
}: ParticipantTileProps) {
    const onUserContextMenu = useUserContextMenu(clientId, userId, displayName);
    const color = colorFor(userId ?? participantIdentity);
    const showVideo = Boolean(videoTrack && !shouldAskToWatchStream);
    const activeVideoSource = (showVideo && videoTrack ? videoTrack.source : null) ?? videoPublication?.source ?? null;
    const tileLiveMediaKind = resolveTileLiveMediaKind(liveMediaKind, activeVideoSource);
    const nativeSpeaking = useNativeMediaRuntimeStore((state) =>
        selectNativeParticipantIdentitiesSpeaking(
            state,
            nativeSessionId,
            participantIdentities,
        )
    );
    const isLocallyMuted = useRemoteParticipantAudioPreferenceStore((state) =>
        !isLocal && userId
            ? selectRemoteParticipantAudioPreference(state, clientId, userId).muted
            : false
    );
    const captureAudioPreference = useRemoteParticipantAudioPreferenceStore((state) =>
        !isLocal && userId
            ? selectRemoteParticipantCaptureAudioPreference(state, clientId, userId)
            : DEFAULT_REMOTE_PARTICIPANT_AUDIO_PREFERENCE
    );
    const setCaptureMuted = useRemoteParticipantAudioPreferenceStore((s) => s.setCaptureMuted);
    const setCaptureVolumePercent = useRemoteParticipantAudioPreferenceStore((s) => s.setCaptureVolumePercent);
    const isLocalPreviewPaused = useVoiceStore((s) => s.isLocalPreviewPaused);
    const setLocalPreviewPaused = useVoiceStore((s) => s.setLocalPreviewPaused);
    const participantIsSpeaking = nativeSessionId ? nativeSpeaking : isSpeaking;
    const showStreamAudioControls = Boolean(showVideo && !isLocal && userId && hasCaptureAudio);
    const showPauseLocalPreviewOverlay = Boolean(
        isLocal
        && showVideo
        && videoTrack?.source === "screen_share"
        && !isLocalPreviewPaused,
    );

    let nameplateMaxWidthClass = "max-w-[calc(100%-1.5rem)]";
    if (showStreamAudioControls && !avoidStageControlOverlay) {
        nameplateMaxWidthClass = "max-w-[calc(50%-3rem)]";
    } else if (tileLiveMediaKind) {
        nameplateMaxWidthClass = "max-w-[calc(100%-4.25rem)]";
    }

    return (
        <div
            className="group/tile relative flex h-full w-full cursor-pointer items-center justify-center overflow-hidden transition-none hover:brightness-110 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
            style={{ backgroundColor: `${color}22` }}
            onClick={onClick}
            onContextMenu={onUserContextMenu}
            role="button"
            tabIndex={0}
            onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onClick();
                }
            }}
            aria-label={displayName}
        >
            {showVideo && videoTrack ? (
                <ParticipantVideo
                    track={videoTrack}
                    audioTracks={audioTracks}
                    isLocal={isLocal}
                    showDebugOverlay={showVideoDebugOverlay}
                />
            ) : (
                <VoiceParticipantAvatar
                    clientId={clientId}
                    userId={userId}
                    displayName={displayName}
                    avatarUrl={avatarUrl}
                    isSpeaking={participantIsSpeaking}
                    avatarSize={avatarSize}
                    ringStrength="full"
                />
            )}
            <SoundboardAvatarToast
                clientId={clientId}
                senderUserId={userId}
                senderIdentity={participantIdentity}
                senderIdentities={participantIdentities}
                sessionId={voiceSessionId ?? nativeSessionId}
                roomId={roomId ?? null}
                variant="tile"
            />
            {videoPublication && shouldAskToWatchStream && (
                <div
                    data-slot="watch-stream-backdrop"
                    className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/10"
                >
                    <WatchStreamButton onClick={onWatchStream} />
                </div>
            )}
            {showVideo && showStopWatchingOverlay && canStopWatchingStream && videoPublication && (
                <div className={cn(
                    "pointer-events-none absolute inset-0 flex items-center justify-center bg-background/0 opacity-0 transition-all duration-150",
                    "group-focus-within/tile:bg-background/15 group-focus-within/tile:opacity-100",
                    "group-hover/tile:bg-background/15 group-hover/tile:opacity-100",
                )}>
                    <StopWatchingStreamButton
                        stream={videoPublication}
                        onClick={onStopWatchingStream}
                    />
                </div>
            )}
            {showPauseLocalPreviewOverlay && (
                <div className={cn(
                    "pointer-events-none absolute inset-0 flex items-center justify-center bg-background/0 opacity-0 transition-all duration-150",
                    "group-focus-within/tile:bg-background/15 group-focus-within/tile:opacity-100",
                    "group-hover/tile:bg-background/15 group-hover/tile:opacity-100",
                )}>
                    <PauseLocalPreviewButton
                        onClick={() => setLocalPreviewPaused(true)}
                    />
                </div>
            )}

            <div className={cn(
                "absolute bottom-3 left-3 flex items-center gap-1 rounded-md bg-popover/85 px-2 py-0.5 text-popover-foreground shadow-sm ring-1 ring-border/50 backdrop-blur-sm",
                nameplateMaxWidthClass,
                "translate-y-1 opacity-0 transition-all duration-200",
                "group-hover/tile:translate-y-0 group-hover/tile:opacity-100",
            )}>
                <VoiceParticipantStatusIndicators
                    isMuted={isMuted}
                    isLocallyMuted={isLocallyMuted}
                    isDeafened={isDeafened}
                    showLiveBadge={false}
                    withTooltips={false}
                    size="sm"
                    className="gap-1"
                />
                <span className="truncate text-xs font-medium">{displayName}</span>
            </div>
            {showStreamAudioControls && userId && (
                <StreamAudioControls
                    muted={captureAudioPreference.muted}
                    volumePercent={captureAudioPreference.volumePercent}
                    avoidStageControlOverlay={avoidStageControlOverlay}
                    hasStageMediaError={hasStageMediaError}
                    onToggleMute={() => {
                        setCaptureMuted(clientId, userId, !captureAudioPreference.muted);
                        applyRemoteParticipantAudioPreference(
                            clientId,
                            userId,
                            participantIdentities,
                        );
                    }}
                    onVolumeChange={(nextVolume) => {
                        setCaptureVolumePercent(clientId, userId, nextVolume);
                        applyRemoteParticipantAudioPreference(
                            clientId,
                            userId,
                            participantIdentities,
                        );
                    }}
                />
            )}
            {tileLiveMediaKind && (
                <VoiceParticipantLiveBadge
                    liveMediaKind={tileLiveMediaKind}
                    withTooltip
                    className="absolute bottom-3 right-3"
                />
            )}
        </div>
    );
}

interface StripTileProps extends TileData {
    isFocused: boolean;
    onClick: () => void;
}

export function StripTile({
    clientId,
    participantIdentity,
    participantIdentities,
    nativeSessionId,
    voiceSessionId,
    roomId,
    userId,
    displayName,
    avatarUrl,
    isSpeaking,
    isLocal,
    isMuted,
    isDeafened,
    liveMediaKind,
    videoPublication,
    videoTrack,
    shouldAskToWatchStream,
    onWatchStream,
    isFocused,
    onClick,
}: StripTileProps) {
    const onUserContextMenu = useUserContextMenu(clientId, userId, displayName);
    const color = colorFor(userId ?? participantIdentity);
    const subscribedVideoTrack = shouldAskToWatchStream ? null : videoTrack;
    const activeVideoSource = subscribedVideoTrack?.source ?? videoPublication?.source ?? null;
    const tileLiveMediaKind = resolveTileLiveMediaKind(liveMediaKind, activeVideoSource);
    const nativeSpeaking = useNativeMediaRuntimeStore((state) =>
        selectNativeParticipantIdentitiesSpeaking(
            state,
            nativeSessionId,
            participantIdentities,
        )
    );
    const isLocallyMuted = useRemoteParticipantAudioPreferenceStore((state) =>
        !isLocal && userId
            ? selectRemoteParticipantAudioPreference(state, clientId, userId).muted
            : false
    );
    const participantIsSpeaking = nativeSessionId ? nativeSpeaking : isSpeaking;

    return (
        <div
            className={cn(
                "group/striptile relative flex h-23 w-34 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-xl",
                "transition-none hover:brightness-110 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                isFocused && "ring-1 ring-ring/60",
            )}
            style={{ backgroundColor: `${color}22` }}
            onClick={onClick}
            onContextMenu={onUserContextMenu}
            role="button"
            tabIndex={0}
            onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onClick();
                }
            }}
            aria-label={displayName}
            aria-pressed={isFocused}
        >
            <VoiceParticipantAvatar
                clientId={clientId}
                userId={userId}
                displayName={displayName}
                avatarUrl={avatarUrl}
                isSpeaking={participantIsSpeaking}
                avatarSize="lg"
                ringStrength="subtle"
            />
            <SoundboardAvatarToast
                clientId={clientId}
                senderUserId={userId}
                senderIdentity={participantIdentity}
                senderIdentities={participantIdentities}
                sessionId={voiceSessionId ?? nativeSessionId}
                roomId={roomId ?? null}
                variant="tile"
                className="top-1.5 px-1.5 py-0.5 text-[11px]"
            />
            {videoPublication && shouldAskToWatchStream && (
                <div
                    data-slot="watch-stream-backdrop"
                    className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/10"
                >
                    <WatchStreamButton compact onClick={onWatchStream} />
                </div>
            )}

            <div className={cn(
                "absolute bottom-2 left-2 flex items-center gap-1 rounded-md bg-popover/85 px-1.5 py-0.5 text-popover-foreground shadow-sm ring-1 ring-border/50 backdrop-blur-sm",
                tileLiveMediaKind ? "max-w-[calc(100%-3.75rem)]" : "max-w-[calc(100%-1rem)]",
                "translate-y-1 opacity-0 transition-all duration-200",
                "group-hover/striptile:translate-y-0 group-hover/striptile:opacity-100",
            )}>
                <VoiceParticipantStatusIndicators
                    isMuted={isMuted}
                    isLocallyMuted={isLocallyMuted}
                    isDeafened={isDeafened}
                    showLiveBadge={false}
                    withTooltips={false}
                    size="xs"
                    className="gap-1"
                />
                <span className="truncate text-xs font-medium">{displayName}</span>
            </div>
            {tileLiveMediaKind && (
                <VoiceParticipantLiveBadge
                    liveMediaKind={tileLiveMediaKind}
                    withTooltip
                    className="absolute bottom-2 right-2"
                />
            )}
        </div>
    );
}

interface StopWatchingStreamButtonProps {
    stream: Pick<VoiceVideoPublication, "source">;
    compact?: boolean;
    onClick: () => void;
}

function StopWatchingStreamButton({ stream, compact = false, onClick }: StopWatchingStreamButtonProps) {
    function handleClick(event: MouseEvent<HTMLButtonElement>) {
        event.stopPropagation();
        onClick();
    }

    return (
        <SimpleTooltip content="Stop watching">
            <Button
                type="button"
                variant="secondary"
                size={compact ? "sm" : "default"}
                onClick={handleClick}
                onKeyDown={(event) => event.stopPropagation()}
                aria-label="Stop watching"
                className={cn(
                    "pointer-events-auto rounded-lg shadow-lg ring-1 ring-border/60 backdrop-blur-md",
                    compact ? "h-7 px-2 text-xs" : "h-10 px-4",
                )}
            >
                <StopWatchingIcon stream={stream} className={compact ? "h-3 w-3" : "h-4 w-4"} />
                <span className="font-medium leading-none">
                    Stop watching
                </span>
            </Button>
        </SimpleTooltip>
    );
}

interface PauseLocalPreviewButtonProps {
    compact?: boolean;
    onClick: () => void;
}

function PauseLocalPreviewButton({ compact = false, onClick }: PauseLocalPreviewButtonProps) {
    function handleClick(event: MouseEvent<HTMLButtonElement>) {
        event.stopPropagation();
        onClick();
    }

    return (
        <SimpleTooltip content="Pause preview">
            <Button
                type="button"
                variant="secondary"
                size={compact ? "sm" : "default"}
                onClick={handleClick}
                onKeyDown={(event) => event.stopPropagation()}
                aria-label="Pause preview"
                className={cn(
                    "pointer-events-auto rounded-lg shadow-lg ring-1 ring-border/60 backdrop-blur-md",
                    compact ? "h-7 px-2 text-xs" : "h-10 px-4",
                )}
            >
                <EyeOff className={compact ? "h-3 w-3" : "h-4 w-4"} aria-hidden="true" />
                <span className="font-medium leading-none">
                    Pause preview
                </span>
            </Button>
        </SimpleTooltip>
    );
}

interface WatchStreamButtonProps {
    compact?: boolean;
    onClick: () => void;
}

function WatchStreamButton({ compact = false, onClick }: WatchStreamButtonProps) {
    const { t } = useTranslation();

    function handleClick(event: MouseEvent<HTMLButtonElement>) {
        event.stopPropagation();
        onClick();
    }

    return (
        <SimpleTooltip content={t("voice.video.actions.watchStream", { defaultValue: "Watch stream" })}>
            <Button
                type="button"
                variant="secondary"
                size={compact ? "sm" : "default"}
                onClick={handleClick}
                onKeyDown={(event) => event.stopPropagation()}
                aria-label={t("voice.video.actions.watchStream", { defaultValue: "Watch stream" })}
                className={cn(
                    "pointer-events-auto rounded-lg shadow-lg ring-1 ring-border/60 backdrop-blur-md",
                    compact ? "h-7 px-2 text-xs" : "h-10 px-4",
                )}
            >
                <ScreenShare className={compact ? "h-3 w-3" : "h-4 w-4"} aria-hidden="true" />
                <span className="font-medium leading-none">
                    {t("voice.video.actions.watchStreamTitle", { defaultValue: "Watch Stream" })}
                </span>
            </Button>
        </SimpleTooltip>
    );
}
