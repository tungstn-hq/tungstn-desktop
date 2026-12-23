import { useEffect, useMemo, useState } from "react";
import {
    Lock,
    PhoneOff,
    Wifi,
} from "lucide-react";
import { useTranslation } from "react-i18next";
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
    resolveLocalVoiceAudioState,
    useVoiceStore,
    type VoiceSession,
} from "@/features/voice";
import { cn } from "@/lib/utils";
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
    showVoiceLatencyTooltip: boolean;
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
    showVoiceLatencyTooltip,
    onOpenVoiceSettings,
    onRetry = () => undefined,
}: LeftPanelVoiceSectionProps) {
    const { t } = useTranslation();
    const leaveCall = useVoiceStore((s) => s.leaveCall);
    const isConnected = connectionState === "connected" && session !== null;
    const isConnecting = connectionState === "connecting";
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
                    <p className="truncate text-xs text-muted-foreground">
                        {voiceRoomName}
                        {voiceSpaceName ? ` / ${voiceSpaceName}` : ""}
                    </p>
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

            <VoiceSessionControls
                session={controlsSession}
                connectionState={connectionState}
                onOpenVoiceSettings={onOpenVoiceSettings}
            />
        </div>
    );
}
