import { LogoutDialog } from "@/features/auth";
import { openSecuritySetup } from "@/features/verification";
import { StyledUserName, useCachedProfile } from "@/features/profile";
import { toast } from "sonner";
import { useEffect, useRef, useState } from "react";
import { Copy, LogOut, UserRound } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
    ScreenShareDialog,
    canUseNativeScreenShare,
    useVoiceStore,
} from "@/features/voice";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { colorFor, localPart } from "@/shared/user-presentation";
import { useClientStore } from "@/stores/client-store";
import { CollapsedVoiceControls } from "./collapsed-voice-controls";
import {
    UserStatusBadge,
    useMutedPushToTalkFeedback,
} from "./voice-status";

interface CollapsedLeftPanelFooterProps {
    className?: string;
    compactVoiceBadge?: boolean;
    interactive?: boolean;
    menuMode?: "collapsed" | "expanded";
    onSettingsClick?: () => void;
    onVoiceSettingsClick?: () => void;
    showCollapsedVoiceControls?: boolean;
    statusBorderClassName?: string;
}

const collapsedVoiceControlsTransitionMs = 150;

export function CollapsedLeftPanelFooter({
    className,
    compactVoiceBadge = false,
    interactive = true,
    menuMode = "collapsed",
    onSettingsClick,
    onVoiceSettingsClick,
    showCollapsedVoiceControls = true,
    statusBorderClassName = "border-card",
}: CollapsedLeftPanelFooterProps) {
    const { t } = useTranslation();
    const profile = useClientStore((s) => s.myProfile);
    const clientIds = useClientStore((s) => s.clientIds);
    const activeClientId = useClientStore((s) => s.activeClientId);
    const joinState = useVoiceStore((s) => s.joinState);
    const setMuted = useVoiceStore((s) => s.setMuted);
    const setDeafened = useVoiceStore((s) => s.setDeafened);
    const setCameraSharing = useVoiceStore((s) => s.setCameraSharing);
    const setScreenSharing = useVoiceStore((s) => s.setScreenSharing);
    const leaveCall = useVoiceStore((s) => s.leaveCall);
    const refreshVoiceConnectionStats = useVoiceStore(
        (s) => s.refreshVoiceConnectionStats,
    );
    const [open, setOpen] = useState(false);
    const [screenShareDialogOpen, setScreenShareDialogOpen] = useState(false);
    const [logoutTarget, setLogoutTarget] = useState<{ clientId: string; displayName: string } | null>(null);
    const [renderVoiceControls, setRenderVoiceControls] = useState(false);
    const [voiceControlsVisible, setVoiceControlsVisible] = useState(false);
    const voiceControlsTimerRef = useRef<number | null>(null);
    const voiceControlsFrameRef = useRef<number | null>(null);
    const userMenuTriggerRef = useRef<HTMLButtonElement | null>(null);

    const userId = profile?.user_id ?? activeClientId ?? clientIds[0] ?? "";
    const cachedProfile = useCachedProfile(activeClientId ?? "", userId);
    const displayName = profile?.display_name ?? localPart(userId);
    const avatarUrl = profile?.avatar_url ?? null;
    const initials = displayName.slice(0, 2).toUpperCase();
    const hasOtherAccounts = clientIds.length > 1;
    const showFullMenu = menuMode === "collapsed";
    const roomVoiceSession =
        joinState.status === "success" ? joinState.data : null;
    let voiceConnectionState: "idle" | "connecting" | "connected" | "failed" =
        "idle";
    if (joinState.status === "loading") {
        voiceConnectionState = "connecting";
    } else if (joinState.status === "failure") {
        voiceConnectionState = "failed";
    } else if (roomVoiceSession) {
        voiceConnectionState = "connected";
    }
    const showVoiceControls =
        interactive && showCollapsedVoiceControls && !!roomVoiceSession;
    const {
        feedbackActive: mutedPushToTalkFeedbackActive,
        warningOpen: mutedPushToTalkWarningOpen,
    } = useMutedPushToTalkFeedback(interactive ? roomVoiceSession : null);

    useEffect(() => {
        if (interactive) return;
        setOpen(false);
    }, [interactive]);

    useEffect(() => {
        if (voiceControlsTimerRef.current !== null) {
            window.clearTimeout(voiceControlsTimerRef.current);
            voiceControlsTimerRef.current = null;
        }
        if (voiceControlsFrameRef.current !== null) {
            window.cancelAnimationFrame(voiceControlsFrameRef.current);
            voiceControlsFrameRef.current = null;
        }

        if (showVoiceControls) {
            setRenderVoiceControls(true);
            setVoiceControlsVisible(false);
            voiceControlsFrameRef.current = window.requestAnimationFrame(() => {
                voiceControlsFrameRef.current = null;
                setVoiceControlsVisible(true);
            });
            return;
        }

        setVoiceControlsVisible(false);
        voiceControlsTimerRef.current = window.setTimeout(() => {
            voiceControlsTimerRef.current = null;
            setRenderVoiceControls(false);
        }, collapsedVoiceControlsTransitionMs);
    }, [showVoiceControls]);

    useEffect(
        () => () => {
            if (voiceControlsTimerRef.current !== null) {
                window.clearTimeout(voiceControlsTimerRef.current);
            }
            if (voiceControlsFrameRef.current !== null) {
                window.cancelAnimationFrame(voiceControlsFrameRef.current);
            }
        },
        [],
    );

    const handleOpenChange = (nextOpen: boolean) => {
        const nextInteractiveOpen = interactive && nextOpen;
        setOpen(nextInteractiveOpen);
        if (nextInteractiveOpen && roomVoiceSession) {
            void refreshVoiceConnectionStats();
        }
    };

    const handleSwitchAccountSelect = () => {
        setOpen(false);
        onSettingsClick?.();
    };

    const handleScreenShareSelect = () => {
        if (!roomVoiceSession) return;
        setScreenShareDialogOpen(true);
    };

    const handleCopyUserId = async () => {
        try {
            await writeClipboardText(userId);
        } catch {
            toast.error(t("common.errors.copyFailed", { defaultValue: "Could not copy to clipboard. Please try again." }));
        }
    };

    const handleLogoutSelect = () => {
        setOpen(false);
        if (activeClientId) setLogoutTarget({ clientId: activeClientId, displayName });
    };

    return (
        <>
            <div
                aria-hidden={!interactive}
                inert={!interactive ? true : undefined}
                className={cn(
                    "flex flex-col items-center gap-2",
                    !interactive && "pointer-events-none",
                    className,
                )}
            >
                {renderVoiceControls && roomVoiceSession && (
                    <CollapsedVoiceControls
                        session={roomVoiceSession}
                                visible={showVoiceControls && voiceControlsVisible}
                        onLeaveCall={() => void leaveCall()}
                        onToggleCamera={() =>
                            void setCameraSharing(true)
                        }
                        onChangeScreenShareSettings={handleScreenShareSelect}
                        onOpenVoiceSettings={onVoiceSettingsClick ?? onSettingsClick ?? (() => undefined)}
                        onStopCamera={() => void setCameraSharing(false)}
                        onStopScreenShare={() => void setScreenSharing(false)}
                        onToggleDeafened={() => void setDeafened(!roomVoiceSession.isDeafened)}
                        onToggleMuted={() => void setMuted(!roomVoiceSession.isMuted)}
                        onToggleScreenShare={handleScreenShareSelect}
                    />
                )}

                <DropdownMenu open={interactive && open} onOpenChange={handleOpenChange}>
                    <DropdownMenuTrigger asChild>
                        <Button
                            data-left-panel-avatar-trigger
                            ref={userMenuTriggerRef}
                            type="button"
                            variant="sidebar"
                            size="inline"
                            tabIndex={interactive ? undefined : -1}
                            className="relative h-10 w-10 rounded-full text-card-foreground focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                            aria-label={t("roomList.userMenu.open", { defaultValue: "Open user menu" })}
                        >
                            <Avatar
                                userId={profile?.user_id}
                                src={avatarUrl}
                                alt={displayName}
                                fallback={displayName}
                                fallbackText={initials}
                                fallbackColor={colorFor(userId)}
                                clientId={activeClientId}
                                size="lg"
                                className="after:hidden"
                                fallbackClassName="text-xs font-bold text-white"
                            />
                            <UserStatusBadge
                                compactConnected={compactVoiceBadge}
                                voiceSession={roomVoiceSession}
                                connectionState={voiceConnectionState}
                                borderClassName={statusBorderClassName}
                                warningActive={mutedPushToTalkFeedbackActive}
                                warningOpen={interactive && mutedPushToTalkWarningOpen}
                            />
                        </Button>
                    </DropdownMenuTrigger>

                    <DropdownMenuContent
                        side="top"
                        align="start"
                        sideOffset={8}
                        collisionPadding={8}
                        className="w-64"
                    >
                        {showFullMenu && (
                            <>
                                <DropdownMenuLabel className="px-2 py-1.5">
                                    <span className="block min-w-0 whitespace-nowrap text-sm font-semibold text-foreground">
                                        <StyledUserName clientId={activeClientId} userId={profile?.user_id} text={displayName} style={(cachedProfile ?? profile)?.username_style} surface="popover" />
                                    </span>
                                    <span className="block truncate text-xs font-normal text-muted-foreground">
                                        {userId}
                                    </span>
                                </DropdownMenuLabel>
                                <DropdownMenuItem onSelect={() => void handleCopyUserId()} className="gap-2">
                                    <Copy className="h-4 w-4" />
                                    {t("roomList.userMenu.copyUserId", { defaultValue: "Copy user ID" })}
                                </DropdownMenuItem>
                            </>
                        )}
                        {!showFullMenu && hasOtherAccounts && onSettingsClick && (
                            <DropdownMenuItem
                                onSelect={handleSwitchAccountSelect}
                                className="gap-2"
                            >
                                <UserRound className="h-4 w-4" />
                                {t("roomList.userMenu.switchAccount", { defaultValue: "Switch account" })}
                            </DropdownMenuItem>
                        )}
                        {(showFullMenu || (hasOtherAccounts && onSettingsClick)) && (
                            <DropdownMenuSeparator />
                        )}
                        <DropdownMenuItem
                            variant="destructive"
                            onSelect={handleLogoutSelect}
                            className="gap-2"
                        >
                            <LogOut className="h-4 w-4" />
                            {t("auth.actions.logOut", { defaultValue: "Log out" })}
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
            </div>

            {logoutTarget && (
                <LogoutDialog
                    key={logoutTarget.clientId}
                    clientId={logoutTarget.clientId}
                    displayName={logoutTarget.displayName}
                    returnFocus={userMenuTriggerRef.current}
                    onClose={() => setLogoutTarget(null)}
                    onReviewRecovery={(returnFocus) => openSecuritySetup(logoutTarget.clientId, "save_recovery", false, returnFocus)}
                />
            )}

            <ScreenShareDialog
                open={screenShareDialogOpen}
                nativeCapture={canUseNativeScreenShare(roomVoiceSession)}
                nativeSessionId={roomVoiceSession?.sessionId}
                isScreenSharing={roomVoiceSession?.isScreenSharing ?? false}
                onOpenChange={setScreenShareDialogOpen}
                onStart={async (options, signal) => {
                    signal.throwIfAborted();
                    if (roomVoiceSession?.isScreenSharing && !options.replace) {
                        await setScreenSharing(false, { signal });
                    }
                    signal.throwIfAborted();
                    await setScreenSharing(true, { ...options, signal });
                }}
            />
        </>
    );
}
