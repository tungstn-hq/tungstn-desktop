import { useDraftStore } from "@/features/timeline";
import { Badge } from "@/components/ui/badge";
import { useState, type ReactNode } from "react";
import { Ban, Hash, Lock, Mail, Undo2, Volume2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { AvatarInteractionTrigger } from "@/components/avatar-motion";
import { FuzzyHighlightedText } from "@/components/fuzzy-highlighted-text";
import { Avatar } from "@/components/ui/avatar";
import { NotificationBadge } from "@/components/ui/notification-badge";
import type { ContextAction } from "@/components/context-actions/context-action-types";
import {
    SidebarMenuButton,
    SidebarMenuItem,
} from "@/components/ui/sidebar";
import {
    Tooltip,
    TooltipTrigger,
} from "@/components/ui/tooltip";
import { RoomType, type MemberInfo, type RoomSummary } from "@/core/types";
import { IgnoreUserDialog } from "@/features/ignored-users";
import { RoomContextMenu } from "@/features/rooms";
import { cn } from "@/lib/utils";
import { colorFor } from "@/shared/user-presentation";
import { useIgnoredUsersStore } from "@/stores/ignored-users-store";
import { roomUnreadKey, useNotificationStore } from "@/stores/notification-store";
import { CollapsedSidebarTooltipContent } from "./collapsed-sidebar-tooltip";
import type { VoiceSidebarParticipant } from "../room-list/use-voice-participants";
import { useRoomRowIntentWarming } from "./use-room-row-intent-warming";
import { VoiceSidebarParticipantList } from "./voice-sidebar-participant-list";

function getRoomButtonSizeClass(useLargeDirectLayout: boolean): string {
    return useLargeDirectLayout ? "h-10" : "h-8";
}

function getCollapsedRoomButtonClass(useLargeDirectLayout: boolean): string {
    if (useLargeDirectLayout) {
        return "group-data-[collapsible=icon]/sidebar:mx-auto group-data-[collapsible=icon]/sidebar:h-10 group-data-[collapsible=icon]/sidebar:w-10 group-data-[collapsible=icon]/sidebar:justify-center group-data-[collapsible=icon]/sidebar:px-0";
    }

    return "group-data-[collapsible=icon]/sidebar:mx-auto group-data-[collapsible=icon]/sidebar:h-8 group-data-[collapsible=icon]/sidebar:w-8 group-data-[collapsible=icon]/sidebar:justify-center group-data-[collapsible=icon]/sidebar:px-0";
}

function getRoomButtonToneClass(isActive: boolean, hasActivity: boolean): string {
    if (isActive) return "bg-accent text-accent-foreground hover:bg-accent hover:text-accent-foreground";
    return hasActivity ? "text-foreground" : "text-muted-foreground";
}

function getDirectAvatarFrameClass(useLargeDirectLayout: boolean): string {
    return cn(
        "absolute top-1/2 flex shrink-0 -translate-y-1/2 items-center justify-center transition-[left,width,height] duration-200 ease-linear",
        useLargeDirectLayout
            ? "left-2 size-8 group-data-[collapsible=icon]/sidebar:left-1"
            : "left-2 size-5 group-data-[collapsible=icon]/sidebar:left-1.5",
    );
}

function getRoomNameLayoutClass(useLargeDirectLayout: boolean, isDirect: boolean): string {
    if (useLargeDirectLayout) {
        return "ml-10 text-base font-medium leading-none transition-opacity duration-150 ease-out group-data-[collapsible=icon]/sidebar:pointer-events-none group-data-[collapsible=icon]/sidebar:opacity-0";
    }

    if (isDirect) {
        return "ml-7 transition-opacity duration-150 ease-out group-data-[collapsible=icon]/sidebar:pointer-events-none group-data-[collapsible=icon]/sidebar:opacity-0";
    }

    return "group-data-[collapsible=icon]/sidebar:hidden";
}

function roomFallbackIcon(
    room: RoomSummary,
    isJoinedVoiceRoom: boolean,
    isJoiningVoiceRoom: boolean,
): ReactNode {
    if (room.room_type === RoomType.VoipRoom) {
        return <Volume2 className={cn(
            "h-4 w-4",
            isJoinedVoiceRoom && "text-success",
            isJoiningVoiceRoom && "text-warning",
        )} />;
    }

    if (room.is_encrypted) return <Lock className="h-4 w-4" />;
    return <Hash className="h-4 w-4" />;
}

interface RoomRowProps {
    room: RoomSummary;
    isActive: boolean;
    showRoomAvatars: boolean;
    directPartner?: MemberInfo | null;
    directLayout?: "compact" | "large";
    nameHighlightQuery?: string;
    isJoinedVoiceRoom?: boolean;
    isJoiningVoiceRoom?: boolean;
    joinedVoiceParticipants?: VoiceSidebarParticipant[];
    ownUserId?: string | null;
    onSelect: () => void;
    enableRoomContextActions?: boolean;
}

export function RoomRow({
    room,
    isActive,
    showRoomAvatars,
    directPartner,
    directLayout = "compact",
    nameHighlightQuery,
    isJoinedVoiceRoom = false,
    isJoiningVoiceRoom = false,
    joinedVoiceParticipants,
    ownUserId = null,
    onSelect,
    enableRoomContextActions = false,
}: RoomRowProps) {
    const { t } = useTranslation();
    const intentHandlers = useRoomRowIntentWarming(room, isActive);
    const hasDraft = useDraftStore((state) => state.roomIds[room.client_id]?.includes(room.room_id) ?? false);
    const [ignoreDialogOpen, setIgnoreDialogOpen] = useState(false);
    const [ignorePending, setIgnorePending] = useState(false);
    const unreadState = useNotificationStore((s) => s.roomUnread[roomUnreadKey(room.client_id, room.room_id)]);
    const highlightCount = unreadState?.highlights ?? room.highlight_count;
    const unreadCount = unreadState?.unread ?? room.unread_count;
    const isMuted = room.push_rule === "DontNotify";
    const isMentionsOnly = room.push_rule === "MentionsOnly";
    const isInvite = room.membership === "Invited";
    const isMarkedUnread = room.is_marked_unread === true;
    const effectiveHighlightCount = isMuted ? 0 : highlightCount;
    const effectiveUnreadCount = isMuted || isMentionsOnly ? 0 : unreadCount;
    const hasHighlight = effectiveHighlightCount > 0 || isInvite;
    const hasUnread = effectiveUnreadCount > 0 || isMarkedUnread || isInvite;
    const hasActivity = hasUnread || hasHighlight;
    const showLeftIndicator = hasActivity;
    const showJoinedVoicePreview = room.room_type === RoomType.VoipRoom && (joinedVoiceParticipants?.length ?? 0) > 0;
    const isOneOnOneDirect = room.is_direct && room.member_count === 2;
    const directIgnoreUserId = isOneOnOneDirect ? directPartner?.user_id ?? null : null;
    const isDirectUserIgnored = useIgnoredUsersStore((s) =>
        directIgnoreUserId
            ? s.byClientId[room.client_id]?.users.some((entry) => entry.user_id === directIgnoreUserId) ?? false
            : false,
    );
    const ignoreUser = useIgnoredUsersStore((s) => s.ignoreUser);
    const unignoreUser = useIgnoredUsersStore((s) => s.unignoreUser);
    const directFallback = directPartner?.display_name?.trim() || room.display_name;
    const directColorId = directPartner?.user_id ?? room.room_id;
    const useLargeDirectLayout = room.is_direct && directLayout === "large";
    const directAvatarLabel = isOneOnOneDirect ? directFallback : room.display_name;
    const directAvatarColorId = isOneOnOneDirect ? directColorId : room.room_id;
    const directAvatarSize = useLargeDirectLayout ? "md" : "xs";
    let roomLeadingVisual: ReactNode;
    const handleConfirmIgnore = async () => {
        if (!directIgnoreUserId) return;
        setIgnorePending(true);
        try {
            await ignoreUser(room.client_id, directIgnoreUserId);
            toast.success(`Ignored ${directIgnoreUserId}`);
            setIgnoreDialogOpen(false);
        } catch (error) {
            toast.error(error instanceof Error ? error.message : String(error));
        } finally {
            setIgnorePending(false);
        }
    };

    const handleUnignore = async () => {
        if (!directIgnoreUserId) return;
        setIgnorePending(true);
        try {
            await unignoreUser(room.client_id, directIgnoreUserId);
            toast.success(`Unignored ${directIgnoreUserId}`);
        } catch (error) {
            toast.error(error instanceof Error ? error.message : String(error));
        } finally {
            setIgnorePending(false);
        }
    };

    const leadingActions: ContextAction[] = [];
    if (directIgnoreUserId) {
        leadingActions.push({
            kind: "item",
            id: isDirectUserIgnored ? "direct.unignore-user" : "direct.ignore-user",
            label: isDirectUserIgnored
                ? t("ignoredUsers.actions.unignoreUser", { defaultValue: "Unignore user" })
                : t("ignoredUsers.actions.ignoreUser", { defaultValue: "Ignore user" }),
            icon: isDirectUserIgnored ? Undo2 : Ban,
            disabled: ignorePending,
            variant: isDirectUserIgnored ? "default" : "destructive",
            onSelect: () => {
                if (isDirectUserIgnored) {
                    void handleUnignore();
                } else {
                    setIgnoreDialogOpen(true);
                }
            },
        });
    }

    if (room.is_direct) {
        roomLeadingVisual = (
            <span className={getDirectAvatarFrameClass(useLargeDirectLayout)}>
                <Avatar
                    userId={directIgnoreUserId}
                    roomId={room.room_id}
                    src={isOneOnOneDirect ? directPartner?.avatar_url : null}
                    alt={directAvatarLabel}
                    fallback={directAvatarLabel}
                    fallbackColor={colorFor(directAvatarColorId)}
                    clientId={room.client_id}
                    size={directAvatarSize}
                    className="size-full transition-[width,height] duration-200 ease-linear"
                />
            </span>
        );
    } else if (showRoomAvatars && room.avatar_url) {
        roomLeadingVisual = (
            <Avatar
                src={room.avatar_url}
                alt={room.display_name}
                fallback={room.display_name}
                fallbackColor={colorFor(room.room_id)}
                clientId={room.client_id}
                size="xs"
                shape="square"
                className="h-5 w-5 shrink-0 rounded object-cover"
            />
        );
    } else {
        roomLeadingVisual = (
            <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                {roomFallbackIcon(room, isJoinedVoiceRoom, isJoiningVoiceRoom)}
            </span>
        );
    }

    return (
        <>
        <SidebarMenuItem>
            <div className="relative w-full">
                <span
                    data-slot="room-unread-indicator"
                    className={cn(
                        "pointer-events-none absolute left-0 top-1/2 w-1 -translate-y-1/2 rounded-r-full bg-foreground transition-[height,transform] duration-100",
                        showLeftIndicator
                            ? "h-2 translate-x-0"
                            : "h-0 -translate-x-1/2",
                    )}
                    aria-hidden
                />

                <Tooltip>
                    <RoomContextMenu
                        room={room}
                        enabled={enableRoomContextActions}
                        leadingActions={leadingActions}
                        canInvite={enableRoomContextActions && room.can_invite}
                        canLeave={enableRoomContextActions}
                    >
                        <TooltipTrigger asChild>
                            <AvatarInteractionTrigger>
                                <SidebarMenuButton
                                    type="button"
                                    onClick={onSelect}
                                    onPointerDown={intentHandlers.onPointerDown}
                                    onPointerEnter={intentHandlers.onPointerEnter}
                                    onPointerLeave={intentHandlers.onPointerLeave}
                                    onFocus={intentHandlers.onFocus}
                                    onBlur={intentHandlers.onBlur}
                                    data-room-id={room.room_id}
                                    aria-current={isActive ? "page" : undefined}
                                    aria-label={room.display_name}
                                    className={cn(
                                        "relative mx-2 w-[calc(100%-1rem)] justify-start gap-2 rounded-md px-2",
                                        getRoomButtonSizeClass(useLargeDirectLayout),
                                        room.is_direct && "transition-[width,margin,height] duration-200 ease-linear",
                                        getCollapsedRoomButtonClass(useLargeDirectLayout),
                                        getRoomButtonToneClass(isActive, hasActivity),
                                    )}
                                >
                                    {roomLeadingVisual}

                                    <span className={cn(
                                        "flex-1 truncate",
                                        getRoomNameLayoutClass(useLargeDirectLayout, room.is_direct),
                                        hasActivity && !isActive && "font-semibold",
                                    )}>
                                        {nameHighlightQuery
                                            ? <FuzzyHighlightedText text={room.display_name} query={nameHighlightQuery} />
                                            : room.display_name}
                                    </span>
                                    {hasDraft && <Badge variant="secondary" className="group-data-[collapsible=icon]/sidebar:hidden">{t("inbox.draft", { defaultValue: "Draft" })}</Badge>}
                                    {isInvite && (
                                        <span
                                            className="ml-2 inline-flex shrink-0 items-center gap-1 rounded-full bg-primary/15 px-2 py-0.5 text-xs font-medium uppercase tracking-wide text-primary group-data-[collapsible=icon]/sidebar:hidden"
                                            aria-label={t("roomList.room.invitedBadge", { defaultValue: "Invited" })}
                                        >
                                            <Mail className="h-3 w-3" />
                                            {t("roomList.room.invitedBadge", { defaultValue: "Invited" })}
                                        </span>
                                    )}
                                    {effectiveHighlightCount > 0 && !isInvite && (
                                        <NotificationBadge
                                            count={effectiveHighlightCount}
                                            size="default"
                                            className="group-data-[collapsible=icon]/sidebar:hidden"
                                            aria-label={t("inbox.mentionCount", {
                                                defaultValue: "{{count}} unread mentions",
                                                defaultValue_one: "{{count}} unread mention",
                                                count: effectiveHighlightCount,
                                            })}
                                        />
                                    )}
                                </SidebarMenuButton>
                            </AvatarInteractionTrigger>
                        </TooltipTrigger>
                    </RoomContextMenu>
                    <CollapsedSidebarTooltipContent>
                        {room.display_name}
                    </CollapsedSidebarTooltipContent>
                </Tooltip>
            </div>
            {showJoinedVoicePreview && (
                <VoiceSidebarParticipantList
                    room={room}
                    participants={joinedVoiceParticipants!}
                    ownUserId={ownUserId}
                />
            )}
        </SidebarMenuItem>
        <IgnoreUserDialog
            open={ignoreDialogOpen}
            pending={ignorePending}
            target={directIgnoreUserId ? {
                userId: directIgnoreUserId,
                displayName: directPartner?.display_name ?? directPartner?.user_id,
            } : null}
            onOpenChange={(open) => {
                if (!ignorePending) setIgnoreDialogOpen(open);
            }}
            onConfirm={handleConfirmIgnore}
        />
        </>
    );
}
