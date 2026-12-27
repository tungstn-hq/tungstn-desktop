import { memo, useState } from "react";
import {
    Headphones,
    Loader2,
    Mic,
    Music2,
    ScreenShare,
    ScreenShareOff,
    Video,
    VideoOff,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SoundboardPopover } from "@/features/soundboard";
import {
    ActiveStreamControlMenu,
    ScreenShareDialog,
    VoiceAudioDeviceMenu,
    VoiceDeafenedIcon,
    VoiceMutedIcon,
    canUseNativeScreenShare,
    resolveLocalVoiceAudioState,
    selectScreenSharePerformanceBottleneck,
    selectScreenSharePerformanceWarning,
    useNativeMediaRuntimeStore,
    useVoiceStore,
    type VoiceSession,
} from "@/features/voice";
import { cn } from "@/lib/utils";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { formatScreenShareOptionsTooltip } from "./voice-status";

interface VoiceSessionControlsProps {
    session: Pick<
        VoiceSession,
        | "isMuted"
        | "isDeafened"
        | "isCameraSharing"
        | "isCameraSharingPending"
        | "isScreenSharing"
        | "isScreenSharingPending"
        | "nativeMedia"
    > & Partial<Pick<VoiceSession, "sessionId" | "clientId" | "roomId">>;
    connectionState?: "connecting" | "connected" | "failed";
    onOpenVoiceSettings: () => void;
}

export const VoiceSessionControls = memo(function VoiceSessionControls({
    session,
    connectionState = "connected",
    onOpenVoiceSettings,
}: VoiceSessionControlsProps) {
    const { t } = useTranslation();
    const setMuted = useVoiceStore((state) => state.setMuted);
    const setDeafened = useVoiceStore((state) => state.setDeafened);
    const setCameraSharing = useVoiceStore((state) => state.setCameraSharing);
    const setScreenSharing = useVoiceStore((state) => state.setScreenSharing);
    const [screenShareDialogOpen, setScreenShareDialogOpen] = useState(false);
    const screenShareSessionId = session.sessionId ?? null;
    const screenSharePerformanceWarning = useNativeMediaRuntimeStore((state) =>
        session.isScreenSharing
            ? selectScreenSharePerformanceWarning(state, screenShareSessionId)
            : null,
    );
    const screenSharePerformanceBottleneck = useNativeMediaRuntimeStore((state) =>
        session.isScreenSharing
            ? selectScreenSharePerformanceBottleneck(state, screenShareSessionId)
            : null,
    );
    const screenShareOptionsTooltip = formatScreenShareOptionsTooltip(
        screenSharePerformanceBottleneck,
        t,
    );
    const localAudio = resolveLocalVoiceAudioState(session);
    const audioControlsDisabled = connectionState === "failed";
    const mediaControlsDisabled = connectionState !== "connected";
    let controlsSurfaceClass = "bg-success/5";
    if (connectionState === "connecting") {
        controlsSurfaceClass = "bg-warning/5";
    } else if (connectionState === "failed") {
        controlsSurfaceClass = "bg-destructive/5";
    }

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
        <>
            <div
                className={cn(
                    "grid grid-cols-5 items-stretch gap-1 px-1.5 py-2",
                    controlsSurfaceClass,
                )}
            >
                <div className="flex min-w-0 w-full gap-px overflow-hidden rounded-lg">
                    <SimpleTooltip content={localAudio.isMuted
                            ? t("voice.controls.unmute", { defaultValue: "Unmute" })
                            : t("voice.controls.mute", { defaultValue: "Mute" })}>
                        <Button
                            type="button"
                            variant={localAudio.isMuted ? "destructive-secondary" : "ghost"}
                            disabled={audioControlsDisabled}
                            onClick={() => void setMuted(!localAudio.isMuted)}
                            aria-label={t("voice.controls.mute", { defaultValue: "Mute" })}
                            aria-pressed={localAudio.isMuted}
                            className="h-auto min-w-0 flex-1 rounded-r-none px-1 py-2 focus-visible:ring-inset"
                        >
                            {localAudio.isMuted ? (
                                <VoiceMutedIcon className="h-4 w-4" aria-hidden="true" />
                            ) : (
                                <Mic className="h-4 w-4" aria-hidden="true" />
                            )}
                        </Button>
                    </SimpleTooltip>
                    <VoiceAudioDeviceMenu
                        deviceType="input"
                        align="start"
                        onOpenSettings={onOpenVoiceSettings}
                        variant={localAudio.isMuted ? "destructive-secondary" : "ghost"}
                        className="h-auto w-4 py-2"
                    />
                </div>

                <div className="flex min-w-0 w-full gap-px overflow-hidden rounded-lg">
                    <SimpleTooltip content={localAudio.isDeafened
                            ? t("voice.controls.undeafen", { defaultValue: "Undeafen" })
                            : t("voice.controls.deafen", { defaultValue: "Deafen" })}>
                        <Button
                            type="button"
                            variant={localAudio.isDeafened ? "destructive-secondary" : "ghost"}
                            disabled={audioControlsDisabled}
                            onClick={() => void setDeafened(!localAudio.isDeafened)}
                            aria-label={t("voice.controls.deafen", { defaultValue: "Deafen" })}
                            aria-pressed={localAudio.isDeafened}
                            className="h-auto min-w-0 flex-1 rounded-r-none px-1 py-2 focus-visible:ring-inset"
                        >
                            {localAudio.isDeafened ? (
                                <VoiceDeafenedIcon className="h-4 w-4" aria-hidden="true" />
                            ) : (
                                <Headphones className="h-4 w-4" aria-hidden="true" />
                            )}
                        </Button>
                    </SimpleTooltip>
                    <VoiceAudioDeviceMenu
                        deviceType="output"
                        align="start"
                        onOpenSettings={onOpenVoiceSettings}
                        variant={localAudio.isDeafened ? "destructive-secondary" : "ghost"}
                        className="h-auto w-4 py-2"
                    />
                </div>

                {session.isScreenSharing ? (
                    <ActiveStreamControlMenu
                        changeSettingsLabel={t("voice.controls.changeScreenShare", {
                            defaultValue: "Change stream settings",
                        })}
                        stopLabel={t("voice.controls.stopScreenShare", {
                            defaultValue: "Stop screen share",
                        })}
                        onChangeSettings={() => setScreenShareDialogOpen(true)}
                        onStop={() => void setScreenSharing(false)}
                        trigger={
                            <SimpleTooltip content={screenShareOptionsTooltip}>
                                <Button
                                    type="button"
                                    variant="secondary"
                                    disabled={mediaControlsDisabled || session.isScreenSharingPending}
                                    aria-label={t("voice.controls.screenShareOptions", {
                                        defaultValue: "Screen share options",
                                    })}
                                    className="relative h-auto w-full rounded-lg px-2 py-2"
                                >
                                    {screenShareIcon}
                                    {screenSharePerformanceWarning && (
                                        <span
                                            data-slot="screen-share-performance-indicator"
                                            className="pointer-events-none absolute right-1.5 top-1.5 h-2 w-2 rounded-full bg-[oklch(from_var(--color-warning)_calc(l*0.72)_c_h)] ring-2 ring-secondary dark:bg-warning"
                                            aria-hidden="true"
                                        />
                                    )}
                                </Button>
                            </SimpleTooltip>
                        }
                    />
                ) : (
                    <SimpleTooltip content={t("voice.controls.shareScreen", { defaultValue: "Share screen" })}>
                        <Button
                            type="button"
                            variant="ghost"
                            onClick={() => setScreenShareDialogOpen(true)}
                            disabled={mediaControlsDisabled || session.isScreenSharingPending}
                            aria-label={t("voice.controls.shareScreen", { defaultValue: "Share screen" })}
                            className="h-auto w-full rounded-lg px-2 py-2"
                        >
                            {screenShareIcon}
                        </Button>
                    </SimpleTooltip>
                )}

                {session.isCameraSharing ? (
                    <ActiveStreamControlMenu
                        changeSettingsLabel={t("voice.controls.changeCameraSettings", {
                            defaultValue: "Change camera settings",
                        })}
                        stopLabel={t("voice.controls.stopCamera", {
                            defaultValue: "Stop camera",
                        })}
                        onChangeSettings={onOpenVoiceSettings}
                        onStop={() => void setCameraSharing(false)}
                        trigger={
                            <SimpleTooltip content={t("voice.controls.cameraOptions", {
                                    defaultValue: "Camera options",
                                })}>
                                <Button
                                    type="button"
                                    variant="secondary"
                                    disabled={mediaControlsDisabled || session.isCameraSharingPending}
                                    aria-label={t("voice.controls.cameraOptions", {
                                        defaultValue: "Camera options",
                                    })}
                                    className="h-auto w-full rounded-lg px-2 py-2"
                                >
                                    {cameraIcon}
                                </Button>
                            </SimpleTooltip>
                        }
                    />
                ) : (
                    <SimpleTooltip content={t("voice.controls.startCamera", { defaultValue: "Start camera" })}>
                        <Button
                            type="button"
                            variant="ghost"
                            onClick={() => void setCameraSharing(true)}
                            disabled={mediaControlsDisabled || session.isCameraSharingPending}
                            aria-label={t("voice.controls.startCamera", { defaultValue: "Start camera" })}
                            className="h-auto w-full rounded-lg px-2 py-2"
                        >
                            {cameraIcon}
                        </Button>
                    </SimpleTooltip>
                )}

                {session.clientId && session.roomId && !mediaControlsDisabled ? (
                    <SoundboardPopover
                        clientId={session.clientId}
                        roomId={session.roomId}
                        canPublishData={session.nativeMedia?.can_publish_data ?? true}
                        soundboardPolicy={session.nativeMedia?.soundboard_policy ?? null}
                        hasNonMsc4577Peers={session.nativeMedia?.has_non_msc4577_peers ?? false}
                        isDeafened={localAudio.isDeafened}
                        side="top"
                        align="center"
                        trigger={
                            <SimpleTooltip content={t("voice.controls.soundboard", { defaultValue: "Soundboard" })}>
                                <Button
                                    type="button"
                                    variant="ghost"
                                    aria-label={t("voice.controls.soundboard", { defaultValue: "Soundboard" })}
                                    className="h-auto w-full rounded-lg px-2 py-2"
                                >
                                    <Music2 className="h-4 w-4" aria-hidden="true" />
                                </Button>
                            </SimpleTooltip>
                        }
                    />
                ) : (
                    <SimpleTooltip content={t("voice.controls.soundboard", { defaultValue: "Soundboard" })}>
                        <Button
                            type="button"
                            variant="ghost"
                            disabled
                            aria-label={t("voice.controls.soundboard", { defaultValue: "Soundboard" })}
                            className="h-auto w-full rounded-lg px-2 py-2"
                        >
                            <Music2 className="h-4 w-4" aria-hidden="true" />
                        </Button>
                    </SimpleTooltip>
                )}
            </div>

            <ScreenShareDialog
                open={screenShareDialogOpen}
                nativeCapture={canUseNativeScreenShare(session)}
                nativeSessionId={session.sessionId}
                isScreenSharing={session.isScreenSharing}
                onOpenChange={setScreenShareDialogOpen}
                onStart={async (options, signal) => {
                    signal.throwIfAborted();
                    if (session.isScreenSharing && !options.replace) {
                        await setScreenSharing(false, { signal });
                    }
                    signal.throwIfAborted();
                    await setScreenSharing(true, { ...options, signal });
                }}
            />
        </>
    );
});
