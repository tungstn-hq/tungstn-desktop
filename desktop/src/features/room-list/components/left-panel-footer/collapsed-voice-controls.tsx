import { useLayoutEffect, useRef, useState } from "react";
import {
    Headphones,
    Loader2,
    Mic,
    Music2,
    PhoneOff,
    ScreenShare,
    ScreenShareOff,
    Video,
    VideoOff,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SimpleTooltip, TooltipProvider } from "@/components/ui/tooltip";
import { SoundboardPopover } from "@/features/soundboard";
import {
    ActiveStreamControlMenu,
    VoiceDeafenedIcon,
    VoiceMutedIcon,
    resolveLocalVoiceAudioState,
    selectScreenSharePerformanceBottleneck,
    selectScreenSharePerformanceWarning,
    useNativeMediaRuntimeStore,
    type VoiceSession,
} from "@/features/voice";
import { cn } from "@/lib/utils";
import {
    CollapsedVoiceControlButton,
    formatScreenShareOptionsTooltip,
} from "./voice-status";

interface CollapsedVoiceControlsProps {
    session: VoiceSession;
    visible: boolean;
    onLeaveCall: () => void;
    onChangeScreenShareSettings: () => void;
    onOpenVoiceSettings: () => void;
    onStopCamera: () => void;
    onStopScreenShare: () => void;
    onToggleCamera: () => void;
    onToggleDeafened: () => void;
    onToggleMuted: () => void;
    onToggleScreenShare: () => void;
}

export function CollapsedVoiceControls({
    session,
    visible,
    onLeaveCall,
    onChangeScreenShareSettings,
    onOpenVoiceSettings,
    onStopCamera,
    onStopScreenShare,
    onToggleCamera,
    onToggleDeafened,
    onToggleMuted,
    onToggleScreenShare,
}: CollapsedVoiceControlsProps) {
    const { t } = useTranslation();
    const localAudio = resolveLocalVoiceAudioState(session);
    const screenSharePerformanceWarning = useNativeMediaRuntimeStore((state) =>
        session.isScreenSharing
            ? selectScreenSharePerformanceWarning(state, session.sessionId)
            : null,
    );
    const screenSharePerformanceBottleneck = useNativeMediaRuntimeStore((state) =>
        session.isScreenSharing
            ? selectScreenSharePerformanceBottleneck(state, session.sessionId)
            : null,
    );
    const screenShareOptionsTooltip = formatScreenShareOptionsTooltip(
        screenSharePerformanceBottleneck,
        t,
    );
    const controlsRef = useRef<HTMLDivElement>(null);
    const [openMenu, setOpenMenu] = useState<"camera" | "screen" | "soundboard" | null>(null);
    useLayoutEffect(() => {
        if (visible) return;
        setOpenMenu(null);
        if (controlsRef.current?.contains(document.activeElement)) {
            document.querySelector<HTMLButtonElement>("[data-left-panel-avatar-trigger]")?.focus();
        }
    }, [visible]);
    const handleMenuCloseAutoFocus = (event: Event) => {
        if (visible) return;
        // Portaled menus live outside the inert controls during the exit animation.
        event.preventDefault();
        if (document.activeElement === document.body) {
            document.querySelector<HTMLButtonElement>("[data-left-panel-avatar-trigger]")?.focus();
        }
    };
    const handleCameraMenuOpenChange = (open: boolean) => setOpenMenu(open ? "camera" : null);
    const handleScreenMenuOpenChange = (open: boolean) => setOpenMenu(open ? "screen" : null);
    const handleSoundboardMenuOpenChange = (open: boolean) => {
        setOpenMenu((current) => {
            if (open) return "soundboard";
            return current === "soundboard" ? null : current;
        });
    };
    let screenShareIcon = (
        <ScreenShare className="h-4 w-4" aria-hidden="true" />
    );
    if (session.isScreenSharingPending) {
        screenShareIcon = (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        );
    } else if (session.isScreenSharing) {
        screenShareIcon = (
            <ScreenShareOff className="h-4 w-4" aria-hidden="true" />
        );
    }

    let cameraIcon = <Video className="h-4 w-4" aria-hidden="true" />;
    if (session.isCameraSharingPending) {
        cameraIcon = (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        );
    } else if (session.isCameraSharing) {
        cameraIcon = <VideoOff className="h-4 w-4" aria-hidden="true" />;
    }

    return (
        <TooltipProvider>
            <div
                ref={controlsRef}
                inert={!visible}
                aria-hidden={!visible}
                className={cn(
                    "flex origin-bottom flex-col items-center gap-1.5 transition-all duration-150 ease-out motion-reduce:transition-none",
                    visible
                        ? "translate-y-0 scale-100 opacity-100"
                        : "pointer-events-none translate-y-2 scale-95 opacity-0",
                )}
            >
                <CollapsedVoiceControlButton
                    active={localAudio.isMuted}
                    activeTone="destructive"
                    toggleLabel={t("voice.controls.mute", { defaultValue: "Mute" })}
                    label={
                        localAudio.isMuted
                            ? t("voice.controls.unmute", { defaultValue: "Unmute" })
                            : t("voice.controls.mute", { defaultValue: "Mute" })
                    }
                    onClick={onToggleMuted}
                >
                    {localAudio.isMuted ? (
                        <VoiceMutedIcon className="h-4 w-4" aria-hidden="true" />
                    ) : (
                        <Mic className="h-4 w-4" aria-hidden="true" />
                    )}
                </CollapsedVoiceControlButton>
                <CollapsedVoiceControlButton
                    active={localAudio.isDeafened}
                    activeTone="destructive"
                    toggleLabel={t("voice.controls.deafen", { defaultValue: "Deafen" })}
                    label={
                        localAudio.isDeafened
                            ? t("voice.controls.undeafen", { defaultValue: "Undeafen" })
                            : t("voice.controls.deafen", { defaultValue: "Deafen" })
                    }
                    onClick={onToggleDeafened}
                >
                    {localAudio.isDeafened ? (
                        <VoiceDeafenedIcon className="h-4 w-4" aria-hidden="true" />
                    ) : (
                        <Headphones className="h-4 w-4" aria-hidden="true" />
                    )}
                </CollapsedVoiceControlButton>
                {session.isScreenSharing ? (
                    <ActiveStreamControlMenu
                        align="start"
                        open={visible && openMenu === "screen"}
                        onOpenChange={handleScreenMenuOpenChange}
                        onCloseAutoFocus={handleMenuCloseAutoFocus}
                        changeSettingsLabel={t("voice.controls.changeScreenShare", {
                            defaultValue: "Change stream settings",
                        })}
                        stopLabel={t("voice.controls.stopScreenShare", {
                            defaultValue: "Stop screen share",
                        })}
                        onChangeSettings={onChangeScreenShareSettings}
                        onStop={onStopScreenShare}
                        trigger={
                            <SimpleTooltip content={screenShareOptionsTooltip} side="right">
                                <Button
                                    type="button"
                                    variant="secondary"
                                    size="icon-md"
                                    disabled={session.isScreenSharingPending}
                                    aria-label={t("voice.controls.screenShareOptions", {
                                        defaultValue: "Screen share options",
                                    })}
                                    className="relative rounded-lg"
                                >
                                    {screenShareIcon}
                                    {screenSharePerformanceWarning && (
                                        <span
                                            data-slot="screen-share-performance-indicator"
                                            className="pointer-events-none absolute right-1 top-1 h-2 w-2 rounded-full bg-[oklch(from_var(--color-warning)_calc(l*0.72)_c_h)] ring-2 ring-secondary dark:bg-warning"
                                            aria-hidden="true"
                                        />
                                    )}
                                </Button>
                            </SimpleTooltip>
                        }
                    />
                ) : (
                    <CollapsedVoiceControlButton
                        disabled={session.isScreenSharingPending}
                        label={t("voice.controls.shareScreen", { defaultValue: "Share screen" })}
                        onClick={onToggleScreenShare}
                    >
                        {screenShareIcon}
                    </CollapsedVoiceControlButton>
                )}
                {session.isCameraSharing ? (
                    <ActiveStreamControlMenu
                        align="start"
                        open={visible && openMenu === "camera"}
                        onOpenChange={handleCameraMenuOpenChange}
                        onCloseAutoFocus={handleMenuCloseAutoFocus}
                        changeSettingsLabel={t("voice.controls.changeCameraSettings", {
                            defaultValue: "Change camera settings",
                        })}
                        stopLabel={t("voice.controls.stopCamera", {
                            defaultValue: "Stop camera",
                        })}
                        onChangeSettings={onOpenVoiceSettings}
                        onStop={onStopCamera}
                        trigger={
                            <SimpleTooltip content={t("voice.controls.cameraOptions", {
                                    defaultValue: "Camera options",
                                })} side="right">
                                <Button
                                    type="button"
                                    variant="secondary"
                                    size="icon-md"
                                    disabled={session.isCameraSharingPending}
                                    aria-label={t("voice.controls.cameraOptions", {
                                        defaultValue: "Camera options",
                                    })}
                                    className="rounded-lg"
                                >
                                    {cameraIcon}
                                </Button>
                            </SimpleTooltip>
                        }
                    />
                ) : (
                    <CollapsedVoiceControlButton
                        disabled={session.isCameraSharingPending}
                        label={t("voice.controls.startCamera", { defaultValue: "Start camera" })}
                        onClick={onToggleCamera}
                    >
                        {cameraIcon}
                    </CollapsedVoiceControlButton>
                )}
                <SoundboardPopover
                    clientId={session.clientId}
                    roomId={session.roomId}
                    canPublishData={session.nativeMedia?.can_publish_data ?? true}
                    soundboardPolicy={session.nativeMedia?.soundboard_policy ?? null}
                    hasNonMsc4577Peers={session.nativeMedia?.has_non_msc4577_peers ?? false}
                    isDeafened={localAudio.isDeafened}
                    open={visible && openMenu === "soundboard"}
                    onOpenChange={handleSoundboardMenuOpenChange}
                    onCloseAutoFocus={handleMenuCloseAutoFocus}
                    side="right"
                    align="end"
                    trigger={
                        <SimpleTooltip
                            content={t("voice.controls.soundboard", { defaultValue: "Soundboard" })}
                            side="right"
                        >
                            <Button
                                type="button"
                                variant={openMenu === "soundboard" ? "secondary" : "ghost"}
                                size="icon-md"
                                aria-label={t("voice.controls.soundboard", { defaultValue: "Soundboard" })}
                                aria-pressed={openMenu === "soundboard"}
                                className="rounded-lg"
                            >
                                <Music2 className="h-4 w-4" aria-hidden="true" />
                            </Button>
                        </SimpleTooltip>
                    }
                />
                <CollapsedVoiceControlButton
                    destructive
                    label={t("voice.controls.leaveCall", { defaultValue: "Leave voice call" })}
                    onClick={onLeaveCall}
                >
                    <PhoneOff className="h-4 w-4" aria-hidden="true" />
                </CollapsedVoiceControlButton>
            </div>
        </TooltipProvider>
    );
}
