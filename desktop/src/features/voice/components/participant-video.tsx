import { memo, useEffect, useRef, type RefObject } from "react";
import { Eye } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { useWindowActive } from "@/hooks/use-window-active";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { cn } from "@/lib/utils";
import { useLocalPreviewVisibility } from "../hooks/use-local-preview-visibility";
import { NativeVideoRenderer } from "../presentation/native-video-renderer";
import { NativeLocalVideoPreview } from "./native-local-video-preview";
import type { VoiceAudioTrack, VoiceVideoTrack } from "../state/voice-store";
import { useVoiceStore } from "../state/voice-store";
import { useNativeVideoStatsForNerds } from "./native-video-stats-overlay";
import { VideoStatsForNerdsOverlay } from "./video-stats-overlay";

export interface ParticipantVideoProps {
    track: VoiceVideoTrack;
    audioTracks: VoiceAudioTrack[];
    isLocal: boolean;
    compact?: boolean;
    showDebugOverlay: boolean;
}

function sameVideoPresentationTrack(
    left: VoiceVideoTrack,
    right: VoiceVideoTrack,
): boolean {
    if (
        left.native !== right.native
        || left.participantIdentity !== right.participantIdentity
        || left.trackSid !== right.trackSid
        || left.source !== right.source
    ) {
        return false;
    }
    if (left.native && right.native) {
        return left.local === right.local
            && left.frameSourceId === right.frameSourceId;
    }
    return !left.native && !right.native && left.track === right.track;
}

function sameAudioPresentationTracks(
    left: VoiceAudioTrack[],
    right: VoiceAudioTrack[],
): boolean {
    return left === right || (
        left.length === right.length
        && left.every((track, index) => {
            const candidate = right[index];
            return candidate !== undefined
                && track.participantIdentity === candidate.participantIdentity
                && track.trackSid === candidate.trackSid
                && track.source === candidate.source
                && track.track === candidate.track;
        })
    );
}

export function areParticipantVideoPropsEqual(
    previous: ParticipantVideoProps,
    next: ParticipantVideoProps,
): boolean {
    if (
        previous.compact !== next.compact
        || previous.isLocal !== next.isLocal
        || previous.showDebugOverlay !== next.showDebugOverlay
        || !sameVideoPresentationTrack(previous.track, next.track)
    ) {
        return false;
    }
    if (!previous.showDebugOverlay && !next.showDebugOverlay) return true;
    return sameAudioPresentationTracks(previous.audioTracks, next.audioTracks);
}

export const ParticipantVideo = memo(function ParticipantVideo({
    track,
    audioTracks,
    isLocal,
    compact = false,
    showDebugOverlay,
}: ParticipantVideoProps) {
    const localPreview = track.native ? track.local : isLocal;
    const pauseLocalPreviewWhenUnfocused = usePreference<boolean>(
        preferenceKeys.voipPauseLocalPreviewWhenUnfocused,
        true,
    );
    const className = cn(
        "h-full w-full bg-background",
        track.source === "screen_share" ? "object-contain" : "object-cover",
        compact && "rounded-xl",
    );
    if (track.native) {
        return (
            <NativeParticipantVideo
                track={track}
                compact={compact}
                showDebugOverlay={showDebugOverlay}
                className={className}
                pauseWhenUnfocused={pauseLocalPreviewWhenUnfocused.value}
            />
        );
    }
    return (
        <BrowserParticipantVideo
            track={track}
            audioTracks={audioTracks}
            compact={compact}
            showDebugOverlay={showDebugOverlay}
            className={className}
            localPreview={localPreview}
            pauseWhenUnfocused={pauseLocalPreviewWhenUnfocused.value}
        />
    );
}, areParticipantVideoPropsEqual);

interface NativeParticipantVideoProps {
    className: string;
    compact: boolean;
    pauseWhenUnfocused: boolean;
    showDebugOverlay: boolean;
    track: Extract<VoiceVideoTrack, { native: true }>;
}

function NativeParticipantVideo({
    className,
    compact,
    pauseWhenUnfocused,
    showDebugOverlay,
    track,
}: NativeParticipantVideoProps) {
    const presentationRef = useRef<HTMLCanvasElement | HTMLVideoElement | null>(null);
    const sessionId = useVoiceStore((state) =>
        state.joinState.status === "success" ? state.joinState.data.sessionId : null
    );
    const isLocalPreviewPaused = useVoiceStore((state) => state.isLocalPreviewPaused);
    const setLocalPreviewPaused = useVoiceStore((state) => state.setLocalPreviewPaused);
    const localPreview = track.local;
    const visibility = useLocalPreviewVisibility({
        enabled: localPreview,
        manuallyPaused: isLocalPreviewPaused,
        pauseWhenUnfocused,
        targetRef: presentationRef,
    });
    const showSuspendedPlaceholder = localPreview && visibility.showSuspendedPlaceholder;
    const isPaused = localPreview && visibility.paused;
    const stats = useNativeVideoStatsForNerds({
        canvasRef: presentationRef,
        enabled: showDebugOverlay && !compact && !isPaused,
        track,
    });

    if (showSuspendedPlaceholder) {
        return (
            <LocalPreviewSuspended
                compact={compact}
                manuallyPaused={visibility.reason === "manual"}
                onShowPreview={
                    visibility.reason === "manual"
                        ? () => setLocalPreviewPaused(false)
                        : undefined
                }
            />
        );
    }

    return (
        <>
            {localPreview ? (
                <NativeLocalVideoPreview
                    canvasRef={presentationRef as RefObject<HTMLCanvasElement | null>}
                    className={className}
                    compact={compact}
                    onFramePresented={stats.onFramePresented}
                    paused={isPaused}
                    sessionId={sessionId}
                    track={track}
                />
            ) : (
                <NativeVideoRenderer
                    className={className}
                    elementRef={presentationRef}
                    onFramePresented={stats.onFramePresented}
                    track={track}
                />
            )}
            {stats.overlay}
        </>
    );
}

interface LocalPreviewSuspendedProps {
    compact: boolean;
    manuallyPaused?: boolean;
    onShowPreview?: () => void;
}

function LocalPreviewSuspended({
    compact,
    manuallyPaused = false,
    onShowPreview,
}: LocalPreviewSuspendedProps) {
    const { t } = useTranslation();
    return (
        <div
            className={cn(
                "flex h-full w-full flex-col items-center justify-center gap-3 bg-background",
                compact && "gap-1.5 rounded-xl",
            )}
            data-local-video-preview-suspended="true"
            role="status"
        >
            <p
                className={cn(
                    "max-w-md px-6 text-center text-sm font-medium text-muted-foreground",
                    compact && "px-2 text-[10px] leading-tight",
                )}
            >
                {t("voice.screenShare.previewPaused", {
                    defaultValue: "Your stream is still running! Preview paused to save resources.",
                })}
            </p>
            {manuallyPaused && onShowPreview && (
                <Button
                    type="button"
                    variant="secondary"
                    size={compact ? "sm" : "default"}
                    onClick={(event) => {
                        event.stopPropagation();
                        onShowPreview();
                    }}
                    onKeyDown={(event) => event.stopPropagation()}
                    className={cn(
                        "pointer-events-auto rounded-lg shadow-sm ring-1 ring-border/60",
                        compact && "h-6 px-2 text-[11px]",
                    )}
                >
                    <Eye className={compact ? "h-3 w-3" : "h-4 w-4"} aria-hidden="true" />
                    <span>
                        {t("voice.screenShare.showPreview", {
                            defaultValue: "Show preview",
                        })}
                    </span>
                </Button>
            )}
        </div>
    );
}

interface BrowserParticipantVideoProps
    extends Omit<ParticipantVideoProps, "isLocal" | "track"> {
    track: Extract<VoiceVideoTrack, { native?: false }>;
    className: string;
    localPreview: boolean;
    pauseWhenUnfocused: boolean;
}

function BrowserParticipantVideo({
    track,
    audioTracks,
    compact = false,
    showDebugOverlay,
    className,
    localPreview,
    pauseWhenUnfocused,
}: BrowserParticipantVideoProps) {
    const ref = useRef<HTMLVideoElement | null>(null);
    const windowActive = useWindowActive();
    const isLocalPreviewPaused = useVoiceStore((state) => state.isLocalPreviewPaused);
    const setLocalPreviewPaused = useVoiceStore((state) => state.setLocalPreviewPaused);
    const visibility = useLocalPreviewVisibility({
        enabled: localPreview,
        manuallyPaused: isLocalPreviewPaused,
        pauseWhenUnfocused: false,
        targetRef: ref,
    });
    const unfocusedSuspended = localPreview && pauseWhenUnfocused && !windowActive;
    const showSuspendedPlaceholder =
        localPreview && (visibility.showSuspendedPlaceholder || unfocusedSuspended);
    const isPaused = localPreview && (visibility.paused || unfocusedSuspended);
    const mediaTrack = track.track;

    useEffect(() => {
        const element = ref.current;
        if (!element || isPaused) return;
        element.autoplay = true;
        element.muted = true;
        element.playsInline = true;
        mediaTrack.attach(element);
        void element.play().catch(() => undefined);
        return () => {
            mediaTrack.detach(element);
            element.srcObject = null;
        };
    }, [mediaTrack, isPaused]);

    if (showSuspendedPlaceholder) {
        return (
            <LocalPreviewSuspended
                compact={compact}
                manuallyPaused={visibility.reason === "manual"}
                onShowPreview={
                    visibility.reason === "manual"
                        ? () => setLocalPreviewPaused(false)
                        : undefined
                }
            />
        );
    }

    return (
        <>
            <video ref={ref} className={className} />
            <VideoStatsForNerdsOverlay
                track={track}
                audioTracks={audioTracks}
                videoRef={ref}
                enabled={showDebugOverlay && !compact && !isPaused}
            />
        </>
    );
}
