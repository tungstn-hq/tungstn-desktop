import { useState } from "react";
import {
    Activity,
    AlertCircle,
    Headphones,
    Loader2,
    Lock,
    MessageSquare,
    Mic,
    Music2,
    PhoneOff,
    ScreenShare,
    ScreenShareOff,
    Video,
    VideoOff,
    Volume2,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { RoomSoundboardPolicy } from "@/core/types";
import { SoundboardPopover } from "@/features/soundboard";
import { cn } from "@/lib/utils";
import type { VoiceVideoPublication } from "../state/voice-store";
import {
    ActiveStreamControlMenu,
    VoiceAudioDeviceMenu,
} from "./voice-control-menus";
import {
    VoiceDeafenedIcon,
    VoiceMutedIcon,
} from "./voice-participant-status-indicators";
import { StopWatchingIcon } from "./voice-room-stream-icons";
import { SimpleTooltip } from "@/components/ui/tooltip";

interface VoiceRoomHeaderOverlayProps {
    roomName: string;
    e2eeEnabled: boolean;
    developerModeEnabled: boolean;
    hasVideoTracks: boolean;
    videoDebugEnabled: boolean;
    videoDebugLoading: boolean;
    chatAvailable: boolean;
    showChat: boolean;
    onOpenRoomSettings?: () => void;
    onToggleVideoDebug: () => void;
    onToggleChat: () => void;
}

export function VoiceRoomHeaderOverlay({
    roomName,
    e2eeEnabled,
    developerModeEnabled,
    hasVideoTracks,
    videoDebugEnabled,
    videoDebugLoading,
    chatAvailable,
    showChat,
    onOpenRoomSettings,
    onToggleVideoDebug,
    onToggleChat,
}: VoiceRoomHeaderOverlayProps) {
    const { t } = useTranslation();

    return (
        <div className={cn(
            "pointer-events-none absolute inset-x-0 top-0 z-10 h-20",
            "bg-linear-to-b from-background/95 via-background/75 to-background/0",
            "-translate-y-1 opacity-0 transition-all duration-300 ease-out",
            "group-hover:translate-y-0 group-hover:opacity-100 group-hover:pointer-events-auto focus-within:translate-y-0 focus-within:opacity-100 focus-within:pointer-events-auto",
        )}>
            <div className="flex items-center gap-2.5 px-4 py-3">
                <div className="flex flex-1 items-center gap-2 min-w-0">
                    <Volume2 className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                    {onOpenRoomSettings ? (
                        <SimpleTooltip
                            content={t("timeline.roomHeader.actions.openSettings", { defaultValue: "Open room settings" })}
                            side="bottom"
                        >
                            <Button
                                type="button"
                                variant="ghost"
                                size="inline"
                                onClick={onOpenRoomSettings}
                                className="min-w-0 max-w-full justify-start hover:bg-transparent hover:text-foreground hover:underline focus-visible:underline underline-offset-4"
                            >
                                <span className="truncate text-sm font-semibold text-foreground drop-shadow">
                                    {roomName}
                                </span>
                            </Button>
                        </SimpleTooltip>
                    ) : (
                        <span className="truncate text-sm font-semibold text-foreground drop-shadow">
                            {roomName}
                        </span>
                    )}
                </div>
                {e2eeEnabled && (
                    <span className="flex shrink-0 items-center gap-1 rounded-full bg-success/25 px-2.5 py-1 text-xs font-medium text-success backdrop-blur-sm">
                        <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                        {t("voice.status.endToEndEncryptedTitle", { defaultValue: "End-to-End Encrypted" })}
                    </span>
                )}
                <div className="flex flex-1 justify-end">
                    <div className="flex items-center gap-1">
                        {developerModeEnabled && hasVideoTracks && (
                            <SimpleTooltip content={videoDebugEnabled ? "Hide stats for nerds" : "Show stats for nerds"}>
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-md"
                                    onClick={onToggleVideoDebug}
                                    aria-label={videoDebugEnabled ? "Hide stats for nerds" : "Show stats for nerds"}
                                    aria-pressed={videoDebugEnabled}
                                    disabled={videoDebugLoading}
                                    className={cn(
                                        "rounded-lg transition-none",
                                        videoDebugEnabled
                                            ? "bg-accent text-accent-foreground"
                                            : "text-muted-foreground",
                                    )}
                                >
                                    <Activity className="h-4 w-4" aria-hidden="true" />
                                </Button>
                            </SimpleTooltip>
                        )}
                        {chatAvailable && (
                            <SimpleTooltip content={showChat ? "Hide chat" : "Show chat"} side="bottom">
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-md"
                                    onClick={onToggleChat}
                                    aria-label={showChat ? "Hide chat" : "Show chat"}
                                    aria-pressed={showChat}
                                    className={cn(
                                        "rounded-lg transition-none",
                                        showChat
                                            ? "bg-accent text-accent-foreground"
                                            : "text-muted-foreground",
                                    )}
                                >
                                    <MessageSquare className="h-4 w-4" aria-hidden="true" />
                                </Button>
                            </SimpleTooltip>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}

interface VoiceRoomControlOverlayProps {
    clientId?: string;
    roomId?: string;
    canPublishData?: boolean;
    soundboardPolicy?: RoomSoundboardPolicy | null;
    hasNonMsc4577Peers?: boolean;
    connectionPending?: boolean;
    mediaError: string | null;
    localMuted: boolean;
    isDeafened: boolean;
    isScreenSharing: boolean;
    isScreenSharingPending: boolean;
    isCameraSharing: boolean;
    isCameraSharingPending: boolean;
    focusedStopWatchingStream: VoiceVideoPublication | null;
    onToggleMute: () => void;
    onToggleDeafen: () => void;
    onToggleScreenShare: () => void;
    onChangeScreenShareSettings: () => void;
    onOpenVoiceSettings: () => void;
    onStopScreenShare: () => void;
    onToggleCamera: () => void;
    onLeave: () => void;
    onStopWatchingFocusedStream: () => void;
}

export function VoiceRoomControlOverlay({
    clientId,
    roomId,
    canPublishData = true,
    soundboardPolicy = null,
    hasNonMsc4577Peers = false,
    connectionPending = false,
    mediaError,
    localMuted,
    isDeafened,
    isScreenSharing,
    isScreenSharingPending,
    isCameraSharing,
    isCameraSharingPending,
    focusedStopWatchingStream,
    onToggleMute,
    onToggleDeafen,
    onToggleScreenShare,
    onChangeScreenShareSettings,
    onOpenVoiceSettings,
    onStopScreenShare,
    onToggleCamera,
    onLeave,
    onStopWatchingFocusedStream,
}: VoiceRoomControlOverlayProps) {
    const { t } = useTranslation();
    const [openControlMenu, setOpenControlMenu] = useState<string | null>(null);
    const handleControlMenuOpenChange = (menuId: string, open: boolean) => {
        setOpenControlMenu((currentMenu) => {
            if (open) return menuId;
            return currentMenu === menuId ? null : currentMenu;
        });
    };
    let screenShareIcon = (
        <ScreenShare className="h-5 w-5" aria-hidden="true" />
    );
    if (isScreenSharingPending) {
        screenShareIcon = (
            <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
        );
    } else if (isScreenSharing) {
        screenShareIcon = (
            <ScreenShareOff className="h-5 w-5" aria-hidden="true" />
        );
    }

    let cameraIcon = <Video className="h-5 w-5" aria-hidden="true" />;
    if (isCameraSharingPending) {
        cameraIcon = (
            <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
        );
    } else if (isCameraSharing) {
        cameraIcon = <VideoOff className="h-5 w-5" aria-hidden="true" />;
    }

    const soundboardLabel = t("voice.controls.soundboard", {
        defaultValue: "Soundboard",
    });
    const isSoundboardOpen = openControlMenu === "soundboard";
    let soundboardControl = (
        <SimpleTooltip content={soundboardLabel}>
            <Button
                type="button"
                variant="ghost"
                size="icon-lg"
                disabled
                aria-label={soundboardLabel}
                className="rounded-full"
            >
                <Music2 className="h-5 w-5" aria-hidden="true" />
            </Button>
        </SimpleTooltip>
    );
    if (clientId && roomId && !connectionPending) {
        soundboardControl = (
            <SoundboardPopover
                clientId={clientId}
                roomId={roomId}
                canPublishData={canPublishData}
                soundboardPolicy={soundboardPolicy}
                hasNonMsc4577Peers={hasNonMsc4577Peers}
                isDeafened={isDeafened}
                open={isSoundboardOpen}
                onOpenChange={(open) =>
                    handleControlMenuOpenChange("soundboard", open)
                }
                side="top"
                align="center"
                trigger={
                    <SimpleTooltip content={soundboardLabel}>
                        <Button
                            type="button"
                            variant={isSoundboardOpen ? "secondary" : "ghost"}
                            size="icon-lg"
                            aria-label={soundboardLabel}
                            aria-pressed={isSoundboardOpen}
                            className="rounded-full"
                        >
                            <Music2 className="h-5 w-5" aria-hidden="true" />
                        </Button>
                    </SimpleTooltip>
                }
            />
        );
    }

    return (
        <div
            className={cn(
                "pointer-events-none absolute inset-x-0 bottom-0 z-10",
                "flex flex-col items-center pb-6 pt-12",
                "bg-linear-to-t from-background/95 via-background/75 to-background/0",
                "translate-y-1 opacity-0 transition-all duration-300 ease-out",
                "group-hover:translate-y-0 group-hover:opacity-100 focus-within:translate-y-0 focus-within:opacity-100",
                openControlMenu && "translate-y-0 opacity-100",
                connectionPending && "translate-y-0 opacity-100",
            )}
            data-control-menu-open={openControlMenu !== null}
        >
            {mediaError && (
                <div className="pointer-events-none mb-3 flex max-w-[min(32rem,calc(100%-2rem))] items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive shadow-lg backdrop-blur-sm">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 truncate">{mediaError}</span>
                </div>
            )}
            <div
                className={cn(
                    "pointer-events-none flex items-center gap-4",
                    "group-hover:pointer-events-auto focus-within:pointer-events-auto",
                    (openControlMenu || connectionPending) && "pointer-events-auto",
                )}
            >
                <div className="bg-card text-card-foreground shadow-lg flex items-center gap-1 rounded-full border border-border p-1 shadow-2xl">
                    <div className="flex items-center gap-px overflow-hidden rounded-full">
                        <SimpleTooltip content={localMuted ? t("voice.controls.unmute", { defaultValue: "Unmute" }) : t("voice.controls.mute", { defaultValue: "Mute" })}>
                            <Button
                                type="button"
                                variant={localMuted ? "destructive-secondary" : "ghost"}
                                size="icon"
                                onClick={onToggleMute}
                                aria-label={t("voice.controls.mute", { defaultValue: "Mute" })}
                                aria-pressed={localMuted}
                                className="h-12 w-10 rounded-r-none focus-visible:ring-inset"
                            >
                                {localMuted ? (
                                    <VoiceMutedIcon className="h-5 w-5" aria-hidden="true" />
                                ) : (
                                    <Mic className="h-5 w-5" aria-hidden="true" />
                                )}
                            </Button>
                        </SimpleTooltip>
                        <VoiceAudioDeviceMenu
                            deviceType="input"
                            align="center"
                            onOpenSettings={onOpenVoiceSettings}
                            onOpenChange={(open) =>
                                handleControlMenuOpenChange("input", open)
                            }
                            variant={localMuted ? "destructive-secondary" : "ghost"}
                            className="h-12 w-7 rounded-r-full"
                            contentClassName="text-popover-foreground"
                        />
                    </div>

                    <div className="flex items-center gap-px overflow-hidden rounded-full">
                        <SimpleTooltip content={isDeafened ? t("voice.controls.undeafen", { defaultValue: "Undeafen" }) : t("voice.controls.deafen", { defaultValue: "Deafen" })}>
                            <Button
                                type="button"
                                variant={isDeafened ? "destructive-secondary" : "ghost"}
                                size="icon"
                                onClick={onToggleDeafen}
                                aria-label={t("voice.controls.deafen", { defaultValue: "Deafen" })}
                                aria-pressed={isDeafened}
                                className="h-12 w-10 rounded-r-none focus-visible:ring-inset"
                            >
                                {isDeafened ? (
                                    <VoiceDeafenedIcon className="h-5 w-5" aria-hidden="true" />
                                ) : (
                                    <Headphones className="h-5 w-5" aria-hidden="true" />
                                )}
                            </Button>
                        </SimpleTooltip>
                        <VoiceAudioDeviceMenu
                            deviceType="output"
                            align="center"
                            onOpenSettings={onOpenVoiceSettings}
                            onOpenChange={(open) =>
                                handleControlMenuOpenChange("output", open)
                            }
                            variant={isDeafened ? "destructive-secondary" : "ghost"}
                            className="h-12 w-7 rounded-r-full"
                            contentClassName="text-popover-foreground"
                        />
                    </div>
                </div>

                <div className="bg-card text-card-foreground shadow-lg flex items-center gap-1 rounded-full border border-border p-1 shadow-2xl">
                    {isScreenSharing ? (
                        <ActiveStreamControlMenu
                            changeSettingsLabel={t("voice.controls.changeScreenShare", {
                                defaultValue: "Change stream settings",
                            })}
                            stopLabel={t("voice.controls.stopScreenShare", {
                                defaultValue: "Stop screen share",
                            })}
                            onChangeSettings={onChangeScreenShareSettings}
                            onStop={onStopScreenShare}
                            onOpenChange={(open) =>
                                handleControlMenuOpenChange("screen", open)
                            }
                            trigger={
                                <SimpleTooltip content={t("voice.controls.screenShareOptions", {
                                        defaultValue: "Screen share options",
                                    })}>
                                    <Button
                                        type="button"
                                        variant="secondary"
                                        size="icon-lg"
                                        disabled={isScreenSharingPending}
                                        aria-label={t("voice.controls.screenShareOptions", {
                                            defaultValue: "Screen share options",
                                        })}
                                        className="rounded-full"
                                    >
                                        {screenShareIcon}
                                    </Button>
                                </SimpleTooltip>
                            }
                        />
                    ) : (
                        <SimpleTooltip content={t("voice.controls.shareScreen", { defaultValue: "Share screen" })}>
                            <Button
                                type="button"
                                variant="ghost"
                                size="icon-lg"
                                onClick={onToggleScreenShare}
                                disabled={connectionPending || isScreenSharingPending}
                                aria-label={t("voice.controls.shareScreen", { defaultValue: "Share screen" })}
                                className="rounded-full"
                            >
                                {screenShareIcon}
                            </Button>
                        </SimpleTooltip>
                    )}

                    {isCameraSharing ? (
                        <ActiveStreamControlMenu
                            changeSettingsLabel={t("voice.controls.changeCameraSettings", {
                                defaultValue: "Change camera settings",
                            })}
                            stopLabel={t("voice.controls.stopCamera", {
                                defaultValue: "Stop camera",
                            })}
                            onChangeSettings={onOpenVoiceSettings}
                            onStop={onToggleCamera}
                            onOpenChange={(open) =>
                                handleControlMenuOpenChange("camera", open)
                            }
                            trigger={
                                <SimpleTooltip content={t("voice.controls.cameraOptions", {
                                        defaultValue: "Camera options",
                                    })}>
                                    <Button
                                        type="button"
                                        variant="secondary"
                                        size="icon-lg"
                                        disabled={isCameraSharingPending}
                                        aria-label={t("voice.controls.cameraOptions", {
                                            defaultValue: "Camera options",
                                        })}
                                        className="rounded-full"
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
                                size="icon-lg"
                                onClick={onToggleCamera}
                                disabled={connectionPending || isCameraSharingPending}
                                aria-label={t("voice.controls.startCamera", { defaultValue: "Start camera" })}
                                className="rounded-full"
                            >
                                {cameraIcon}
                            </Button>
                        </SimpleTooltip>
                    )}

                    {soundboardControl}
                </div>

                <SimpleTooltip content={focusedStopWatchingStream ? t("voice.controls.stopWatching", { defaultValue: "Stop watching" }) : t("voice.controls.disconnect", { defaultValue: "Disconnect" })}>
                    <Button
                        type="button"
                        variant={focusedStopWatchingStream ? "secondary" : "destructive"}
                        size="icon-lg"
                        onClick={focusedStopWatchingStream ? onStopWatchingFocusedStream : onLeave}
                        aria-label={focusedStopWatchingStream ? t("voice.controls.stopWatching", { defaultValue: "Stop watching" }) : t("voice.controls.disconnect", { defaultValue: "Disconnect" })}
                        className="rounded-full shadow-2xl"
                    >
                        {focusedStopWatchingStream ? (
                            <StopWatchingIcon stream={focusedStopWatchingStream} className="h-6 w-6" />
                        ) : (
                            <PhoneOff className="h-6 w-6" aria-hidden="true" />
                        )}
                    </Button>
                </SimpleTooltip>
            </div>
        </div>
    );
}
