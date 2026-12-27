import { useEffect, useRef, useState, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { Mic } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
    SimpleTooltip,
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@/components/ui/tooltip";
import {
    VoiceDeafenedIcon,
    VoiceMutedIcon,
    resolveLocalVoiceAudioState,
    type ScreenSharePerformanceWarning,
    type VoiceSession,
} from "@/features/voice";
import { cn } from "@/lib/utils";

const mutedPushToTalkWarningDurationMs = 2400;
const mutedPushToTalkWarningCooldownMs = 15000;
const mutedPushToTalkFeedbackDurationMs = 380;

export function formatVoiceLatency(latencyMs: number | null, measuringLabel: string): string {
    return latencyMs === null ? measuringLabel : `${latencyMs}ms`;
}

export function formatPacketLoss(packetLossPercent: number | null, measuringLabel: string): string {
    if (packetLossPercent === null) return measuringLabel;
    if (packetLossPercent < 0.05) return "0%";
    return `${packetLossPercent.toFixed(1)}%`;
}

export function formatLiveKitServer(serverUrl: string): string {
    try {
        return new URL(serverUrl).host;
    } catch {
        return serverUrl;
    }
}

export function formatVoiceEncryptionStatus(session: VoiceSession, t: TFunction): string {
    if (session.e2eeVerificationRequired) {
        return t("voice.status.encryption.verificationNeeded", { defaultValue: "Verification needed" });
    }
    if (session.e2eeError) return t("voice.status.encryption.error", { defaultValue: "Error" });
    if (session.e2eeEnabled) return t("voice.status.encryption.endToEnd", { defaultValue: "End-to-end" });
    if (session.e2eeRequired) return t("voice.status.encryption.settingUp", { defaultValue: "Setting up" });
    return t("voice.status.encryption.notEndToEnd", { defaultValue: "Not end-to-end" });
}

export function formatScreenShareOptionsTooltip(
    bottleneck: ScreenSharePerformanceWarning | null,
    t: TFunction,
): string {
    if (bottleneck) {
        return t("voice.controls.screenShareOptionsPerformanceLimited", {
            actualFps: bottleneck.actualFps,
            targetFps: bottleneck.targetFps,
            defaultValue:
                "Screen share options — FPS limited by system performance ({{actualFps}}/{{targetFps}} fps)",
        });
    }
    return t("voice.controls.screenShareOptions", {
        defaultValue: "Screen share options",
    });
}

export function formatVoiceMicStatus(session: VoiceSession, t: TFunction): string {
    const localAudio = resolveLocalVoiceAudioState(session);
    if (session.microphoneState === "starting") {
        return t("voice.status.mic.starting", { defaultValue: "Starting..." });
    }
    if (session.microphoneState === "unavailable") {
        return t("voice.status.mic.unavailable", { defaultValue: "Unavailable" });
    }
    if (localAudio.isMuted) return t("voice.status.mic.muted", { defaultValue: "Muted" });
    if (session.isPushToTalkEnabled) {
        return session.isTransmitting
            ? t("voice.status.mic.transmitting", { defaultValue: "Transmitting" })
            : t("voice.status.mic.pushToTalk", { defaultValue: "Push to talk" });
    }
    return t("voice.status.mic.open", { defaultValue: "Open" });
}

function getUserStatusBadgeIcon(session: VoiceSession) {
    const localAudio = resolveLocalVoiceAudioState(session);
    if (localAudio.isDeafened) return VoiceDeafenedIcon;
    if (localAudio.isMuted) return VoiceMutedIcon;
    return Mic;
}

function getUserStatusBadgeColorClass(session: VoiceSession, isInactive: boolean): string {
    if (session.isPushToTalkEnabled) {
        if (session.isTransmitting) return "bg-green-500";
        return "bg-background";
    }

    if (isInactive) return "bg-destructive";
    return "bg-green-500";
}

function formatUserStatusBadgeLabel(
    session: VoiceSession,
    warningActive: boolean,
    t: TFunction,
): string {
    if (warningActive) {
        return t("voice.status.pushToTalkBlocked", { defaultValue: "Push to talk blocked" });
    }

    if (session.isDeafened) return t("voice.controls.deafened", { defaultValue: "Deafened" });
    if (session.isMuted) return t("voice.controls.muted", { defaultValue: "Muted" });

    if (session.isPushToTalkEnabled) {
        if (session.isTransmitting) {
            return t("voice.status.transmittingAudio", { defaultValue: "Transmitting audio" });
        }

        return t("voice.status.pushToTalkIdle", { defaultValue: "Push to talk idle" });
    }

    return t("voice.status.connectedToVoice", { defaultValue: "Connected to voice" });
}

function getUserStatusBadgeIconClass(
    session: VoiceSession,
    warningActive: boolean,
    isInactive: boolean,
): string {
    if (warningActive) return "text-warning-foreground";
    if (isInactive) return "text-destructive";
    if (session.isTransmitting) return "text-success-foreground";
    return "text-muted-foreground";
}

export function UserStatusBadge({
    compactConnected = false,
    voiceSession,
    connectionState,
    borderClassName,
    warningActive = false,
    warningOpen = false,
}: {
    compactConnected?: boolean;
    voiceSession: VoiceSession | null;
    connectionState?: "idle" | "connecting" | "connected" | "failed";
    borderClassName: string;
    warningActive?: boolean;
    warningOpen?: boolean;
}) {
    const { t } = useTranslation();
    const [tooltipOpen, setTooltipOpen] = useState(false);
    const resolvedConnectionState = connectionState
        ?? (voiceSession ? "connected" : "idle");
    const surface = borderClassName === "border-sidebar" ? "sidebar" : "background";

    if (resolvedConnectionState === "connecting" || resolvedConnectionState === "failed") {
        const isConnecting = resolvedConnectionState === "connecting";
        const label = isConnecting
            ? t("voice.status.connecting", { defaultValue: "Voice connecting" })
            : t("voice.status.connectionFailed", { defaultValue: "Voice connection failed" });
        return (
            <SimpleTooltip content={label}>
                <span
                    role="img"
                    data-slot="user-status-badge"
                    data-surface={surface}
                    className={cn(
                        "absolute -bottom-px -right-px h-[11px] w-[11px] rounded-full border-2 transition-colors duration-150",
                        borderClassName,
                        isConnecting
                            ? "bg-warning"
                            : "bg-destructive",
                    )}
                    aria-label={label}
                />
            </SimpleTooltip>
        );
    }

    if (voiceSession) {
        const isInactive = voiceSession.isMuted || voiceSession.isDeafened;
        const BadgeIcon = getUserStatusBadgeIcon(voiceSession);
        const renderCompactBadge =
            compactConnected || !voiceSession.isPushToTalkEnabled;
        const badgeColorClass = getUserStatusBadgeColorClass(voiceSession, isInactive);
        const showWarning = warningActive || warningOpen;
        const badgeLabel = formatUserStatusBadgeLabel(voiceSession, showWarning, t);
        const badgeIconClass = getUserStatusBadgeIconClass(voiceSession, showWarning, isInactive);
        const tooltipLabel = warningOpen
            ? `${badgeLabel}. ${t("voice.status.pushToTalkBlockedDescription", {
                defaultValue: "Unmute or undeafen to transmit while holding push to talk.",
            })}`
            : badgeLabel;

        return (
            <SimpleTooltip
                content={tooltipLabel}
                open={warningOpen || tooltipOpen}
                onOpenChange={setTooltipOpen}
            >
                <span
                    role="img"
                    data-slot="user-status-badge"
                    data-surface={showWarning ? "warning" : surface}
                    className={cn(
                        "absolute flex items-center justify-center rounded-full border-2 text-success-foreground transition-[width,height,bottom,right,background-color] duration-150 ease-linear",
                        renderCompactBadge
                            ? "-bottom-px -right-px h-[11px] w-[11px]"
                            : "-bottom-1 -right-1 h-5 w-5",
                        borderClassName,
                        badgeColorClass,
                        showWarning && "border-warning bg-warning",
                    )}
                    aria-label={badgeLabel}
                >
                    {!renderCompactBadge && (
                        <BadgeIcon
                            className={cn(
                                "h-3 w-3 transition-[opacity,transform,color] duration-150 ease-linear",
                                badgeIconClass,
                            )}
                            aria-hidden="true"
                        />
                    )}
                </span>
            </SimpleTooltip>
        );
    }

    return (
        <span
            data-slot="user-status-badge"
            data-surface={surface}
            className={cn(
                "absolute -bottom-px -right-px h-[11px] w-[11px] rounded-full border-2 bg-green-500",
                borderClassName,
            )}
            aria-hidden="true"
        />
    );
}

export function useMutedPushToTalkFeedback(voiceSession: VoiceSession | null) {
    const showMutedPushToTalkWarning =
        !!voiceSession &&
        voiceSession.isPushToTalkEnabled &&
        voiceSession.isPushToTalkActive &&
        (voiceSession.isMuted || voiceSession.isDeafened) &&
        !voiceSession.isTransmitting;
    const [warningOpen, setWarningOpen] = useState(false);
    const [feedbackActive, setFeedbackActive] = useState(false);
    const warningTimerRef = useRef<number | null>(null);
    const warningCooldownUntilRef = useRef(0);
    const feedbackTimerRef = useRef<number | null>(null);
    const feedbackFrameRef = useRef<number | null>(null);
    const wasBlockedRef = useRef(false);

    useEffect(() => {
        const wasBlocked = wasBlockedRef.current;
        wasBlockedRef.current = showMutedPushToTalkWarning;

        if (!showMutedPushToTalkWarning) {
            setWarningOpen(false);
            if (warningTimerRef.current !== null) {
                window.clearTimeout(warningTimerRef.current);
                warningTimerRef.current = null;
            }
            return;
        }

        if (wasBlocked) return;

        if (feedbackTimerRef.current !== null) {
            window.clearTimeout(feedbackTimerRef.current);
            feedbackTimerRef.current = null;
        }
        if (feedbackFrameRef.current !== null) {
            window.cancelAnimationFrame(feedbackFrameRef.current);
        }
        setFeedbackActive(false);
        feedbackFrameRef.current = window.requestAnimationFrame(() => {
            feedbackFrameRef.current = null;
            setFeedbackActive(true);
            feedbackTimerRef.current = window.setTimeout(() => {
                feedbackTimerRef.current = null;
                setFeedbackActive(false);
            }, mutedPushToTalkFeedbackDurationMs);
        });

        const now = Date.now();
        if (now < warningCooldownUntilRef.current) return;

        warningCooldownUntilRef.current =
            now + mutedPushToTalkWarningCooldownMs;
        setWarningOpen(true);
        if (warningTimerRef.current !== null) {
            window.clearTimeout(warningTimerRef.current);
        }
        warningTimerRef.current = window.setTimeout(() => {
            warningTimerRef.current = null;
            setWarningOpen(false);
        }, mutedPushToTalkWarningDurationMs);
    }, [showMutedPushToTalkWarning]);

    useEffect(
        () => () => {
            if (warningTimerRef.current !== null) {
                window.clearTimeout(warningTimerRef.current);
            }
            if (feedbackTimerRef.current !== null) {
                window.clearTimeout(feedbackTimerRef.current);
            }
            if (feedbackFrameRef.current !== null) {
                window.cancelAnimationFrame(feedbackFrameRef.current);
            }
        },
        [],
    );

    return { feedbackActive, warningOpen };
}

export function CollapsedVoiceControlButton({
    active,
    activeTone = "default",
    destructive = false,
    disabled = false,
    label,
    toggleLabel,
    onClick,
    children,
}: {
    active?: boolean;
    activeTone?: "default" | "destructive";
    destructive?: boolean;
    disabled?: boolean;
    label: string;
    toggleLabel?: string;
    onClick: () => void;
    children: ReactNode;
}) {
    let variant: "destructive" | "destructive-secondary" | "secondary" | "ghost" = "ghost";
    if (destructive) {
        variant = "destructive";
    } else if (active) {
        variant = activeTone === "destructive" ? "destructive-secondary" : "secondary";
    }

    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    type="button"
                    variant={variant}
                    size="icon-md"
                    disabled={disabled}
                    onClick={onClick}
                    aria-label={toggleLabel ?? label}
                    aria-pressed={active}
                    className="rounded-lg"
                >
                    {children}
                </Button>
            </TooltipTrigger>
            <TooltipContent side="right" align="center" sideOffset={10}>
                {label}
            </TooltipContent>
        </Tooltip>
    );
}
