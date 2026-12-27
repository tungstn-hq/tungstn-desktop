/**
 * LeftPanelFooter — docked bottom section of the room-list sidebar.
 *
 * Stacks the active voice session section (when connected) above the local user
 * identity section, keeping the 40px identity row centered at 33px from the
 * workspace frame bottom (`py-3.25` = 13px) to align with the single-line composer.
 */

import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Settings } from "lucide-react";
import { useClientStore } from "@/stores/client-store";
import { openConversation } from "@/features/navigation";
import {
    markVoiceJoinPerformance,
    useVoiceStore,
} from "@/features/voice";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { StyledUserName, useCachedProfile } from "@/features/profile";
import { MemberCardBackgroundLayer } from "@/features/timeline";
import { AvatarInteractionTrigger } from "@/components/avatar-motion";
import { Button } from "@/components/ui/button";
import { CopyText } from "@/components/ui/copy-text";
import {
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@/components/ui/tooltip";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { buildRoomUpgradeIndex, findSpaceFilterForRoom } from "@/lib/room-upgrades";
import { cn } from "@/lib/utils";
import { localPart } from "@/shared/user-presentation";
import { CollapsedLeftPanelFooter } from "./left-panel-footer/collapsed-footer";
import {
    LeftPanelVoiceSection,
} from "./left-panel-footer/voice-section";

export { CollapsedLeftPanelFooter } from "./left-panel-footer/collapsed-footer";

interface LeftPanelFooterProps {
    onSettingsClick?: () => void;
    onVoiceSettingsClick?: () => void;
}

interface LeftPanelFooterContentProps extends LeftPanelFooterProps {
    showVoiceLatencyTooltip?: boolean;
}

export function LeftPanelFooter({
    onSettingsClick,
    onVoiceSettingsClick,
    showVoiceLatencyTooltip = true,
}: LeftPanelFooterContentProps) {
    const { t } = useTranslation();
    const profile = useClientStore((s) => s.myProfile);
    const clientIds = useClientStore((s) => s.clientIds);
    const activeClientId = useClientStore((s) => s.activeClientId);
    const joinState = useVoiceStore((s) => s.joinState);
    const joinRoom = useVoiceStore((s) => s.joinRoom);
    const rooms = useRoomStore((s) => s.rooms);
    const activeRoomId = useRoomStore((s) => s.activeRoomId);
    const spaces = useSpaceStore((s) => s.spaces);
    const roomFilters = useSpaceStore((s) => s.roomFilters);
    const roomUpgradeIndex = useMemo(() => buildRoomUpgradeIndex(rooms), [rooms]);

    const userId = profile?.user_id ?? activeClientId ?? clientIds[0] ?? "";
    const cachedProfile = useCachedProfile(activeClientId ?? "", userId);
    const displayName = profile?.display_name ?? localPart(userId);
    const memberCardBackgroundsPref = usePreference<boolean>(
        preferenceKeys.showMemberCardBackgrounds,
        true,
    );
    const cardBackgroundEnabled = Boolean(
        activeClientId
        && profile?.user_id
        && !memberCardBackgroundsPref.isLoading
        && memberCardBackgroundsPref.value === true,
    );
    const [hasActiveBackground, setHasActiveBackground] = useState(false);

    useEffect(() => {
        if (!cardBackgroundEnabled) setHasActiveBackground(false);
    }, [cardBackgroundEnabled]);

    const showBackgroundScrim = cardBackgroundEnabled && hasActiveBackground;

    const roomVoiceSession =
        joinState.status === "success" ? joinState.data : null;
    const voiceRoomId = roomVoiceSession?.roomId
        ?? (joinState.status === "loading" || joinState.status === "failure"
            ? joinState.roomId
            : null);
    const voiceClientId = roomVoiceSession?.clientId
        ?? (joinState.status === "loading" || joinState.status === "failure"
            ? joinState.clientId
            : null);
    let voiceConnectionState: "idle" | "connecting" | "connected" | "failed" =
        "idle";
    if (joinState.status === "loading") {
        voiceConnectionState = "connecting";
    } else if (joinState.status === "failure") {
        voiceConnectionState = "failed";
    } else if (roomVoiceSession) {
        voiceConnectionState = "connected";
    }
    const voicePanelConnectionState = voiceConnectionState === "idle"
        ? "connected"
        : voiceConnectionState;
    const voiceRoom = voiceRoomId
        ? (rooms.find((r) => r.room_id === voiceRoomId) ?? null)
        : null;
    const voiceRoomName =
        voiceRoom?.display_name ?? voiceRoomId ?? t("voice.roomFallback", { defaultValue: "Voice room" });
    const voiceSpaceFilter = voiceRoomId && activeClientId
        ? findSpaceFilterForRoom(
            roomFilters,
            activeClientId,
            voiceRoomId,
            roomUpgradeIndex,
        )
        : null;
    const voiceSpaceName = voiceSpaceFilter
        ? (spaces.find((space) =>
            space.client_id === voiceSpaceFilter.client_id
            && space.space_id === voiceSpaceFilter.space_id,
        )?.display_name ?? null)
        : null;

    useEffect(() => {
        if (
            joinState.status !== "success"
            || !joinState.attemptId
            || joinState.startedAt === undefined
        ) return;
        markVoiceJoinPerformance({
            attemptId: joinState.attemptId,
            clientId: joinState.data.clientId,
            roomId: joinState.data.roomId,
            startedAt: joinState.startedAt,
        }, "connected-ui-rendered");
    }, [joinState]);

    return (
        <div className="min-w-0">
            {voiceRoomId && (
                <div data-voice-panel-slot>
                    <LeftPanelVoiceSection
                        session={roomVoiceSession}
                        connectionState={voicePanelConnectionState}
                        pendingManualMuted={joinState.status === "loading"
                            ? joinState.manualMuted
                            : false}
                        pendingDeafened={joinState.status === "loading"
                            ? joinState.isDeafened
                            : false}
                        voiceRoomName={voiceRoomName}
                        voiceSpaceName={voiceSpaceName}
                        isViewingVoiceRoom={activeRoomId === voiceRoomId}
                        showVoiceLatencyTooltip={showVoiceLatencyTooltip}
                        onReturnToVoiceRoom={voiceClientId && voiceRoomId
                            ? () => {
                                openConversation(voiceClientId, voiceRoomId, undefined, "room");
                            }
                            : undefined}
                        onOpenVoiceSettings={onVoiceSettingsClick ?? onSettingsClick ?? (() => undefined)}
                        onRetry={() => {
                            if (!voiceClientId) return;
                            if (voiceRoom?.upgrade.successor_room_id) {
                                openConversation(voiceClientId, voiceRoomId, undefined, "room");
                                return;
                            }
                            void joinRoom(voiceClientId, voiceRoomId);
                        }}
                    />
                </div>
            )}
            {/* User identity section — 13px (`py-3.25`) + 20px (half of h-10 avatar) = 33px center */}
            <AvatarInteractionTrigger>
                <div
                    data-username-hover
                    className={cn(
                        "group relative isolate flex items-center gap-2.5 overflow-hidden px-3.75 py-3.25",
                        voiceRoomId && "border-t border-border",
                    )}
                >
                    {cardBackgroundEnabled && activeClientId && profile?.user_id && (
                        <MemberCardBackgroundLayer
                            clientId={activeClientId}
                            userId={profile.user_id}
                            onActiveChange={setHasActiveBackground}
                        />
                    )}
                    {showBackgroundScrim && (
                        <span
                            aria-hidden="true"
                            data-slot="user-status-background-scrim"
                            className="user-status-background-scrim pointer-events-none absolute inset-0 z-10"
                        />
                    )}
                    <CollapsedLeftPanelFooter
                        className="relative z-30 shrink-0"
                        interactive
                        menuMode="expanded"
                        onSettingsClick={onSettingsClick}
                        onVoiceSettingsClick={onVoiceSettingsClick}
                        showCollapsedVoiceControls={false}
                        statusBorderClassName="border-background"
                    />

                    <div className="relative z-20 min-w-0 flex-1">
                        <p className="min-w-0 whitespace-nowrap text-sm font-semibold leading-snug text-foreground">
                            <StyledUserName clientId={activeClientId} userId={profile?.user_id} text={displayName} style={(cachedProfile ?? profile)?.username_style} surface="footer" />
                        </p>
                        <CopyText
                            text={userId}
                            className={cn(
                                "block max-w-full truncate text-xs leading-snug transition-none",
                                showBackgroundScrim ? "text-foreground/80" : "text-muted-foreground",
                            )}
                        />
                    </div>

                    {onSettingsClick && (
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <Button
                                    type="button"
                                    variant="sidebar"
                                    size="icon-md"
                                    onClick={onSettingsClick}
                                    aria-label={t("settings.layout.title", { defaultValue: "Settings" })}
                                    className={cn(
                                        "relative z-30 shrink-0",
                                        showBackgroundScrim
                                            ? "user-status-action-backdrop"
                                            : "text-muted-foreground",
                                    )}
                                >
                                    <Settings className="h-5 w-5" />
                                </Button>
                            </TooltipTrigger>
                            <TooltipContent side="top" align="center" sideOffset={10}>
                                {t("settings.layout.title", { defaultValue: "Settings" })}
                            </TooltipContent>
                        </Tooltip>
                    )}
                </div>
            </AvatarInteractionTrigger>
        </div>
    );
}
