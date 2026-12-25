import { useEffect, useMemo, useState } from "react";
import {
    Lock,
    MonitorPlay,
    PhoneOff,
    Volume2,
    VolumeX,
    Wifi,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import * as roomBridge from "@/core/bridge/rooms";
import type { MemberInfo } from "@/core/types";
import { Button } from "@/components/ui/button";
import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@/components/ui/popover";
import {
    SimpleTooltip,
    Tooltip,
    TooltipContent,
    TooltipProvider,
    TooltipTrigger,
} from "@/components/ui/tooltip";
import {
    applyRemoteParticipantAudioPreference,
    DEFAULT_REMOTE_PARTICIPANT_AUDIO_PREFERENCE,
    pickDefaultActivePipStreamKey,
    resolveLocalVoiceAudioState,
    selectRemoteParticipantCaptureAudioPreference,
    selectWatchedRemoteStreams,
    StopWatchingIcon,
    useRemoteParticipantAudioPreferenceStore,
    useVoiceStore,
    type VoiceSession,
} from "@/features/voice";
import { cn } from "@/lib/utils";
import { matchesMatrixUserIdentity } from "@/shared/matrix-participant-identity";
import { localPart } from "@/shared/user-presentation";
import { useClientStore } from "@/stores/client-store";
import { VoiceSessionControls } from "./voice-session-controls";
import {
    formatLiveKitServer,
    formatPacketLoss,
    formatVoiceEncryptionStatus,
    formatVoiceLatency,
    formatVoiceMicStatus,
} from "./voice-status";

const voiceLatencyRefreshIntervalMs = 2000;

interface VoiceConnectionDetailsControlProps {
    session: VoiceSession | null;
    connectionState: "connecting" | "connected" | "failed";
    connectionLabel: string;
    connectionButtonToneClass: string;
    voiceRoomName: string;
    voiceSpaceName: string | null;
    showVoiceLatencyTooltip: boolean;
    onRetry: () => void;
}

function VoiceConnectionDetailsControl({
    session,
    connectionState,
    connectionLabel,
    connectionButtonToneClass,
    voiceRoomName,
    voiceSpaceName,
    showVoiceLatencyTooltip,
    onRetry,
}: VoiceConnectionDetailsControlProps) {
    const { t } = useTranslation();
    const refreshVoiceConnectionStats = useVoiceStore(
        (s) => s.refreshVoiceConnectionStats,
    );
    const voiceConnectionStats = useVoiceStore((s) =>
        s.voiceConnectionStats?.sessionId === session?.sessionId
            ? s.voiceConnectionStats
            : null,
    );
    const [voiceDetailsOpen, setVoiceDetailsOpen] = useState(false);
    const isConnected = connectionState === "connected" && session !== null;
    const isConnecting = connectionState === "connecting";
    const measuringLabel = t("voice.status.measuring", {
        defaultValue: "Measuring...",
    });
    const voiceLatencyLabel = formatVoiceLatency(
        voiceConnectionStats?.latencyMs ?? null,
        measuringLabel,
    );
    const packetLossLabel = formatPacketLoss(
        voiceConnectionStats?.packetLossPercent ?? null,
        measuringLabel,
    );
    const voiceParticipantCount = session?.participants.length ?? 0;
    const voiceEncryptionStatus = session
        ? formatVoiceEncryptionStatus(session, t)
        : measuringLabel;
    let voiceMicStatus: string = t("voice.status.mic.unavailable", {
        defaultValue: "Unavailable",
    });
    if (session) {
        voiceMicStatus = formatVoiceMicStatus(session, t);
    } else if (isConnecting) {
        voiceMicStatus = t("voice.status.mic.starting", {
            defaultValue: "Starting...",
        });
    }
    const liveKitServer = session
        ? formatLiveKitServer(session.liveKitServerUrl)
        : measuringLabel;

    useEffect(() => {
        if (!isConnected || !session) return;
        void refreshVoiceConnectionStats();
        const refreshTimer = window.setInterval(
            () => void refreshVoiceConnectionStats(),
            voiceLatencyRefreshIntervalMs,
        );
        return () => window.clearInterval(refreshTimer);
    }, [isConnected, refreshVoiceConnectionStats, session?.sessionId]);

    return (
        <TooltipProvider>
            <Popover
                open={voiceDetailsOpen}
                onOpenChange={(open) => {
                    if (!isConnected) return;
                    setVoiceDetailsOpen(open);
                    if (open) void refreshVoiceConnectionStats();
                }}
            >
                <Tooltip>
                    <TooltipTrigger asChild>
                        <PopoverTrigger asChild>
                            <Button
                                type="button"
                                variant="ghost"
                                size="icon-md"
                                className={cn(
                                    "shrink-0 rounded-lg focus-visible:ring-ring/60",
                                    connectionButtonToneClass,
                                )}
                                onClick={connectionState === "failed" ? onRetry : undefined}
                                onMouseEnter={isConnected
                                    ? () => void refreshVoiceConnectionStats()
                                    : undefined}
                                onFocus={isConnected
                                    ? () => void refreshVoiceConnectionStats()
                                    : undefined}
                                aria-label={isConnected
                                    ? t("voice.details.aria", {
                                        latency: voiceLatencyLabel,
                                        defaultValue: "Voice connection details, latency {{latency}}",
                                    })
                                    : connectionLabel}
                            >
                                <Wifi className="h-5 w-5" aria-hidden="true" />
                            </Button>
                        </PopoverTrigger>
                    </TooltipTrigger>
                    {isConnected && !voiceDetailsOpen && showVoiceLatencyTooltip && (
                        <TooltipContent>
                            {voiceLatencyLabel}
                        </TooltipContent>
                    )}
                </Tooltip>
                <PopoverContent
                    side="top"
                    align="start"
                    pointer
                    pointerClassName="fill-secondary"
                    className="w-64 rounded-md border-0 bg-secondary p-0 text-secondary-foreground shadow-xl"
                >
                    <div className="p-3">
                        <div className="flex items-center gap-2.5">
                            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-success/20 text-success">
                                <Wifi className="h-5 w-5" aria-hidden="true" />
                            </div>
                            <div className="min-w-0 flex-1">
                                <p className="truncate text-sm font-semibold text-foreground">
                                    {t("voice.details.title", { defaultValue: "Voice connection" })}
                                </p>
                                <p className="truncate text-xs text-muted-foreground">
                                    {voiceRoomName}
                                </p>
                            </div>
                            <div className="shrink-0 text-right">
                                <p className="text-sm font-semibold text-success">
                                    {voiceLatencyLabel}
                                </p>
                                <p className="text-xs uppercase text-muted-foreground">
                                    {t("voice.details.rtt", { defaultValue: "RTT" })}
                                </p>
                            </div>
                        </div>
                        <div className="mt-3 space-y-1.5 text-xs">
                            {voiceSpaceName && (
                                <div className="flex items-center justify-between gap-3">
                                    <span className="text-muted-foreground">
                                        {t("voice.details.space", { defaultValue: "Space" })}
                                    </span>
                                    <span className="min-w-0 truncate text-right text-foreground">
                                        {voiceSpaceName}
                                    </span>
                                </div>
                            )}
                            <div className="flex items-center justify-between gap-3">
                                <span className="text-muted-foreground">{t("voice.details.server", { defaultValue: "Server" })}</span>
                                <span className="min-w-0 truncate text-right font-medium text-foreground">
                                    {liveKitServer}
                                </span>
                            </div>
                            <div className="flex items-center justify-between gap-3">
                                <span className="text-muted-foreground">
                                    {t("voice.details.participants", { defaultValue: "Participants" })}
                                </span>
                                <span className="font-medium text-foreground">
                                    {voiceParticipantCount}
                                </span>
                            </div>
                            <div className="flex items-center justify-between gap-3">
                                <span className="text-muted-foreground">{t("voice.details.packetLoss", { defaultValue: "Packet loss" })}</span>
                                <span className="font-medium text-foreground">
                                    {packetLossLabel}
                                </span>
                            </div>
                            <div className="flex items-center justify-between gap-3">
                                <span className="text-muted-foreground">{t("voice.details.encryption", { defaultValue: "Encryption" })}</span>
                                {session?.e2eeError ? (
                                    <SimpleTooltip content={session.e2eeError}>
                                        <span
                                            data-slot="voice-encryption-status"
                                            className="font-medium text-destructive"
                                        >
                                            {voiceEncryptionStatus}
                                        </span>
                                    </SimpleTooltip>
                                ) : (
                                    <span
                                        data-slot="voice-encryption-status"
                                        className="font-medium text-foreground"
                                    >
                                        {voiceEncryptionStatus}
                                    </span>
                                )}
                            </div>
                            <div className="flex items-center justify-between gap-3">
                                <span className="text-muted-foreground">{t("voice.details.mic", { defaultValue: "Mic" })}</span>
                                <span className="font-medium text-foreground">
                                    {voiceMicStatus}
                                </span>
                            </div>
                        </div>
                    </div>
                </PopoverContent>
            </Popover>
        </TooltipProvider>
    );
}

interface LeftPanelVoiceSectionProps {
    session: VoiceSession | null;
    connectionState?: "connecting" | "connected" | "failed";
    pendingManualMuted?: boolean;
    pendingDeafened?: boolean;
    voiceRoomName: string;
    voiceSpaceName: string | null;
    isViewingVoiceRoom?: boolean;
    showVoiceLatencyTooltip: boolean;
    onReturnToVoiceRoom?: () => void;
    onOpenVoiceSettings: () => void;
    onRetry?: () => void;
}

export function LeftPanelVoiceSection({
    session,
    connectionState = "connected",
    pendingManualMuted = false,
    pendingDeafened = false,
    voiceRoomName,
    voiceSpaceName,
    isViewingVoiceRoom = false,
    showVoiceLatencyTooltip,
    onReturnToVoiceRoom,
    onOpenVoiceSettings,
    onRetry = () => undefined,
}: LeftPanelVoiceSectionProps) {
    const { t } = useTranslation();
    const leaveCall = useVoiceStore((s) => s.leaveCall);
    const stopWatchingRemoteVideoTrack = useVoiceStore((s) => s.stopWatchingRemoteVideoTrack);
    const setFocusedUserId = useVoiceStore((s) => s.setFocusedUserId);
    const myUserId = useClientStore((s) => s.myProfile?.user_id ?? null);
    const [members, setMembers] = useState<MemberInfo[]>([]);
    const isConnected = connectionState === "connected" && session !== null;
    const isConnecting = connectionState === "connecting";

    const watchedRemoteStreams = useMemo(
        () => selectWatchedRemoteStreams(session, myUserId),
        [session, myUserId],
    );
    const activeWatchedStream = useMemo(() => {
        if (!session || watchedRemoteStreams.length === 0) return null;
        const requested = session.activePipStreamKey ?? null;
        const matched = requested
            ? watchedRemoteStreams.find((entry) => entry.streamKey === requested)
            : undefined;
        if (matched) return matched;
        const fallbackKey = pickDefaultActivePipStreamKey(
            session.roomId,
            watchedRemoteStreams.map((entry) => entry.streamKey),
            watchedRemoteStreams.map((entry) => entry.publication),
        );
        return watchedRemoteStreams.find((entry) => entry.streamKey === fallbackKey)
            ?? watchedRemoteStreams[0]
            ?? null;
    }, [session, watchedRemoteStreams]);

    const sessionClientId = session?.clientId ?? null;
    const sessionRoomId = session?.roomId ?? null;
    useEffect(() => {
        if (!sessionClientId || !sessionRoomId || watchedRemoteStreams.length === 0) {
            setMembers((prev) => (prev.length === 0 ? prev : []));
            return;
        }
        let cancelled = false;
        void roomBridge
            .getRoomMembers(sessionClientId, sessionRoomId)
            .then((nextMembers) => {
                if (!cancelled) setMembers(nextMembers);
            })
            .catch(() => undefined);
        return () => {
            cancelled = true;
        };
    }, [sessionClientId, sessionRoomId, watchedRemoteStreams.length]);

    const watchedStreamerName = useMemo(() => {
        if (!activeWatchedStream) return "";
        const member = members.find((entry) =>
            matchesMatrixUserIdentity(activeWatchedStream.userId, entry.user_id),
        );
        const rawName = member?.display_name?.trim();
        return rawName || localPart(activeWatchedStream.userId);
    }, [activeWatchedStream, members]);

    const captureAudioPreference = useRemoteParticipantAudioPreferenceStore((state) =>
        sessionClientId && activeWatchedStream?.userId
            ? selectRemoteParticipantCaptureAudioPreference(
                state,
                sessionClientId,
                activeWatchedStream.userId,
            )
            : DEFAULT_REMOTE_PARTICIPANT_AUDIO_PREFERENCE,
    );
    const setCaptureMuted = useRemoteParticipantAudioPreferenceStore((s) => s.setCaptureMuted);

    const extraWatchedCount = Math.max(0, watchedRemoteStreams.length - 1);
    const canReturnToVoiceRoom = Boolean(!isViewingVoiceRoom && onReturnToVoiceRoom);
    const returnToVoiceTooltip = t("voice.controls.returnToRoom", {
        roomName: voiceRoomName,
        defaultValue: "Return to {{roomName}}",
    });
    const roomLocationText = `${voiceRoomName}${voiceSpaceName ? ` / ${voiceSpaceName}` : ""}`;
    let connectionLabel: string = t("voice.status.connectionFailed", {
        defaultValue: "Voice connection failed",
    });
    if (isConnected) {
        connectionLabel = t("voice.status.connected", {
            defaultValue: "Voice connected",
        });
    } else if (isConnecting) {
        connectionLabel = t("voice.status.connecting", {
            defaultValue: "Voice connecting",
        });
    }
    const localAudio = resolveLocalVoiceAudioState(
        session,
        { manualMuted: pendingManualMuted, isDeafened: pendingDeafened },
    );
    const controlsSession = useMemo(
        () => (session
            ? {
                ...session,
                isMuted: localAudio.isMuted,
                isDeafened: localAudio.isDeafened,
            }
            : {
                isMuted: localAudio.isMuted,
                isDeafened: localAudio.isDeafened,
                isCameraSharing: false,
                isCameraSharingPending: false,
                isScreenSharing: false,
                isScreenSharingPending: false,
            }),
        [session, localAudio.isMuted, localAudio.isDeafened],
    );
    let headerToneClass = "bg-success/10";
    let connectionButtonToneClass =
        "bg-success/20 text-success hover:bg-success/20 hover:text-success";
    let connectionTextToneClass = "text-success";
    if (isConnecting) {
        headerToneClass = "bg-warning/10";
        connectionButtonToneClass =
            "bg-warning/20 text-warning hover:bg-warning/20 hover:text-warning";
        connectionTextToneClass = "text-warning";
    } else if (connectionState === "failed") {
        headerToneClass = "bg-destructive/10";
        connectionButtonToneClass =
            "bg-destructive/20 text-destructive hover:bg-destructive/20 hover:text-destructive";
        connectionTextToneClass = "text-destructive";
    }

    return (
        <div data-voice-panel-state={connectionState}>
            <div
                aria-live="polite"
                className={cn("flex items-center gap-2 px-2.5 py-2", headerToneClass)}
            >
                <VoiceConnectionDetailsControl
                    session={session}
                    connectionState={connectionState}
                    connectionLabel={connectionLabel}
                    connectionButtonToneClass={connectionButtonToneClass}
                    voiceRoomName={voiceRoomName}
                    voiceSpaceName={voiceSpaceName}
                    showVoiceLatencyTooltip={showVoiceLatencyTooltip}
                    onRetry={onRetry}
                />
                <div className="min-w-0 flex-1">
                    <p className={cn(
                        "flex items-center gap-1 truncate text-sm font-semibold",
                        connectionTextToneClass,
                    )}>
                        {connectionLabel}
                        {session?.e2eeEnabled && !session.e2eeError && !session.e2eeVerificationRequired && (
                            <Lock
                                className="h-2.5 w-2.5 shrink-0"
                                aria-label={t("voice.status.endToEndEncrypted", { defaultValue: "End-to-end encrypted" })}
                            />
                        )}
                    </p>
                    {canReturnToVoiceRoom ? (
                        <SimpleTooltip content={returnToVoiceTooltip}>
                            <Button
                                type="button"
                                variant="ghost"
                                onClick={onReturnToVoiceRoom}
                                aria-label={returnToVoiceTooltip}
                                data-slot="voice-return-to-room-button"
                                className="block h-auto max-w-full justify-start truncate rounded-xs p-0 text-left text-xs font-normal text-muted-foreground hover:bg-transparent hover:text-foreground hover:underline focus-visible:ring-1 focus-visible:ring-ring"
                            >
                                {roomLocationText}
                            </Button>
                        </SimpleTooltip>
                    ) : (
                        <p className="truncate text-xs text-muted-foreground">
                            {roomLocationText}
                        </p>
                    )}
                </div>
                <SimpleTooltip content={t("voice.controls.leaveCall", { defaultValue: "Leave voice call" })}>
                    <Button
                        type="button"
                        size="icon-md"
                        variant="destructive"
                        onClick={() => void leaveCall()}
                        aria-label={t("voice.controls.leaveCall", { defaultValue: "Leave voice call" })}
                        className="shrink-0 rounded-full"
                    >
                        <PhoneOff className="h-4 w-4" aria-hidden="true" />
                    </Button>
                </SimpleTooltip>
            </div>

            {session && activeWatchedStream && (
                <div
                    data-slot="voice-watching-strip"
                    className="flex items-center gap-1.5 border-t border-border/60 bg-muted/35 px-2.5 py-1.5"
                >
                    <MonitorPlay
                        className="h-3.5 w-3.5 shrink-0 text-primary"
                        aria-hidden="true"
                    />
                    <Button
                        type="button"
                        variant="ghost"
                        onClick={() => {
                            setFocusedUserId(activeWatchedStream.userId);
                            onReturnToVoiceRoom?.();
                        }}
                        className="h-auto min-w-0 flex-1 justify-start truncate rounded-xs p-0 text-left text-xs font-medium text-foreground hover:bg-transparent hover:underline focus-visible:ring-1 focus-visible:ring-ring"
                    >
                        {extraWatchedCount > 0
                            ? t("voice.watchingStrip.watchingMultiple", {
                                name: watchedStreamerName,
                                extraCount: extraWatchedCount,
                                defaultValue: "Watching {{name}} +{{extraCount}}",
                            })
                            : t("voice.watchingStrip.watching", {
                                name: watchedStreamerName,
                                defaultValue: "Watching {{name}}",
                            })}
                    </Button>
                    {activeWatchedStream.hasCaptureAudio && activeWatchedStream.userId && (
                        <SimpleTooltip
                            content={captureAudioPreference.muted
                                ? t("voice.participants.actions.unmuteStream", { defaultValue: "Unmute stream" })
                                : t("voice.participants.actions.muteStream", { defaultValue: "Mute stream" })}
                        >
                            <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                aria-label={captureAudioPreference.muted
                                    ? t("voice.participants.actions.unmuteStream", { defaultValue: "Unmute stream" })
                                    : t("voice.participants.actions.muteStream", { defaultValue: "Mute stream" })}
                                aria-pressed={captureAudioPreference.muted}
                                onClick={() => {
                                    setCaptureMuted(
                                        session.clientId,
                                        activeWatchedStream.userId,
                                        !captureAudioPreference.muted,
                                    );
                                    applyRemoteParticipantAudioPreference(
                                        session.clientId,
                                        activeWatchedStream.userId,
                                        [activeWatchedStream.publication.participantIdentity],
                                    );
                                }}
                                className="h-6 w-6 shrink-0 text-muted-foreground hover:text-foreground"
                            >
                                {captureAudioPreference.muted ? (
                                    <VolumeX className="h-3.5 w-3.5" aria-hidden="true" />
                                ) : (
                                    <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
                                )}
                            </Button>
                        </SimpleTooltip>
                    )}
                    <SimpleTooltip
                        content={t("voice.pip.stopWatching", {
                            name: watchedStreamerName,
                            defaultValue: "Stop watching {{name}}'s stream",
                        })}
                    >
                        <Button
                            type="button"
                            variant="destructive-ghost"
                            size="icon"
                            aria-label={t("voice.pip.stopWatching", {
                                name: watchedStreamerName,
                                defaultValue: "Stop watching {{name}}'s stream",
                            })}
                            onClick={() => {
                                void stopWatchingRemoteVideoTrack(
                                    activeWatchedStream.publication.participantIdentity,
                                    activeWatchedStream.publication.trackSid,
                                ).catch(() => undefined);
                            }}
                            className="h-6 w-6 shrink-0"
                        >
                            <StopWatchingIcon
                                stream={activeWatchedStream.publication}
                                className="h-3.5 w-3.5"
                            />
                        </Button>
                    </SimpleTooltip>
                </div>
            )}

            <VoiceSessionControls
                session={controlsSession}
                connectionState={connectionState}
                onOpenVoiceSettings={onOpenVoiceSettings}
            />
        </div>
    );
}
