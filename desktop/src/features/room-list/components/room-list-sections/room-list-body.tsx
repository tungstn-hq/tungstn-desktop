import { useMemo } from "react";
import { create } from "zustand";
import { ChevronDown, Inbox, MessagesSquare, Plus, Volume2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { NotificationBadge } from "@/components/ui/notification-badge";
import {
    SidebarMenuButton,
    SidebarMenuItem,
} from "@/components/ui/sidebar";
import { sidebarItemStackClassName } from "@/components/ui/sidebar-item-styles";
import { Separator } from "@/components/ui/separator";
import {
    Tooltip,
    TooltipProvider,
    TooltipTrigger,
} from "@/components/ui/tooltip";
import { RoomType, type MemberInfo, type RoomSummary } from "@/core/types";
import { directRoomPartnerKey } from "@/features/direct-messages";
import { cn } from "@/lib/utils";
import { registerActiveWorkspaceResetter } from "@/stores/active-workspace-reset-registry";
import {
    CollapsedSidebarTooltipContent,
    CollapsedSidebarTooltipContext,
} from "./collapsed-sidebar-tooltip";
import { RoomRow } from "./room-row";
import type { VoiceSidebarParticipant } from "../room-list/use-voice-participants";

export interface RoomListSectionsState {
    roomsOpen: boolean;
    voiceOpen: boolean;
    toggleRoomsOpen: () => void;
    toggleVoiceOpen: () => void;
    setRoomsOpen: (open: boolean) => void;
    setVoiceOpen: (open: boolean) => void;
    reset: () => void;
}

export const useRoomListSectionsStore = create<RoomListSectionsState>((set) => ({
    roomsOpen: true,
    voiceOpen: true,
    toggleRoomsOpen: () => set((state) => ({ roomsOpen: !state.roomsOpen })),
    toggleVoiceOpen: () => set((state) => ({ voiceOpen: !state.voiceOpen })),
    setRoomsOpen: (roomsOpen) => set({ roomsOpen }),
    setVoiceOpen: (voiceOpen) => set({ voiceOpen }),
    reset: () => set({ roomsOpen: true, voiceOpen: true }),
}));

export function resetRoomListSectionsState(): void {
    useRoomListSectionsStore.getState().reset();
}

registerActiveWorkspaceResetter("room-list-sections", resetRoomListSectionsState);

type RoomListSection = "rooms" | "voice";

type RoomListItem =
    | { kind: "inbox"; key: string }
    | { kind: "empty"; key: string; message: string }
    | { kind: "section"; key: string; label: string; section: RoomListSection }
    | { kind: "separator"; key: string }
    | { kind: "room"; key: string; room: RoomSummary; section?: RoomListSection }
    | { kind: "new-chat"; key: string }
    | { kind: "spacer"; key: string };

function RoomSectionHeader({
    label,
    section,
    isOpen,
    onToggle,
}: {
    label: string;
    section: RoomListSection;
    isOpen: boolean;
    onToggle: () => void;
}) {
    const { t } = useTranslation();
    const Icon = section === "rooms" ? MessagesSquare : Volume2;
    const toggleLabel = isOpen
        ? t("spaces.contents.collapse", {
            name: label,
            defaultValue: "Collapse {{name}}",
        })
        : t("spaces.contents.expand", {
            name: label,
            defaultValue: "Expand {{name}}",
        });

    return (
        <div
            data-state={isOpen ? "open" : "closed"}
            className="group/collapsible w-full px-2"
        >
            <Button
                type="button"
                variant="sidebar"
                size="sm"
                aria-expanded={isOpen}
                aria-label={toggleLabel}
                onClick={onToggle}
                className="w-full justify-start overflow-hidden px-2 uppercase tracking-widest text-muted-foreground group-data-[collapsible=icon]/sidebar:hidden"
            >
                <span className="translate-y-[0.5px] truncate">{label}</span>
                <ChevronDown className="ml-auto h-3.5 w-3.5 transition-transform group-data-[state=open]/collapsible:rotate-180" />
            </Button>
            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        type="button"
                        variant="sidebar"
                        size="icon-md"
                        aria-expanded={isOpen}
                        aria-label={toggleLabel}
                        onClick={onToggle}
                        className="hidden w-full text-muted-foreground group-data-[collapsible=icon]/sidebar:flex"
                    >
                        <span className="relative flex h-7 w-14 items-center justify-center">
                            <Separator className="absolute left-0 top-1/2 w-full! -translate-y-1/2 bg-border/70" />
                            <span className="relative flex h-6 items-center justify-center gap-0.5 rounded-full bg-card px-1.5">
                                <Icon className="h-3.5 w-3.5" />
                                <ChevronDown className="h-2.5 w-2.5 transition-transform group-data-[state=open]/collapsible:rotate-180" />
                            </span>
                        </span>
                    </Button>
                </TooltipTrigger>
                <CollapsedSidebarTooltipContent>{toggleLabel}</CollapsedSidebarTooltipContent>
            </Tooltip>
        </div>
    );
}

function RoomSectionSeparator() {
    return (
        <div className="px-2 py-1.5 group-data-[collapsible=icon]/sidebar:hidden">
            <Separator className="bg-border/70" />
        </div>
    );
}

function InboxRow({
    isActive,
    mentionCount,
    onInboxClick,
}: {
    isActive: boolean;
    mentionCount: number;
    onInboxClick: () => void;
}) {
    const { t } = useTranslation();
    const inboxLabel = t("inbox.title", { defaultValue: "Inbox" });
    const hasMentions = mentionCount > 0;
    let toneClass = "text-muted-foreground";
    if (isActive) {
        toneClass = "bg-accent text-accent-foreground hover:bg-accent hover:text-accent-foreground";
    } else if (hasMentions) {
        toneClass = "text-foreground";
    }

    return (
        <SidebarMenuItem>
            <Tooltip>
                <TooltipTrigger asChild>
                    <SidebarMenuButton
                        type="button"
                        onClick={onInboxClick}
                        data-slot="sidebar-inbox-row"
                        aria-current={isActive ? "page" : undefined}
                        aria-label={inboxLabel}
                        className={cn(
                            "relative mx-2 h-10 w-[calc(100%-1rem)] justify-start gap-2 rounded-md px-2 transition-[width,margin,height] duration-200 ease-linear [&>svg]:size-5",
                            "group-data-[collapsible=icon]/sidebar:mx-auto group-data-[collapsible=icon]/sidebar:h-10 group-data-[collapsible=icon]/sidebar:w-10 group-data-[collapsible=icon]/sidebar:justify-center group-data-[collapsible=icon]/sidebar:px-0",
                            toneClass,
                        )}
                    >
                        <Inbox
                            className={cn(
                                "absolute top-1/2 left-3.5 -translate-y-1/2 transition-[left] duration-200 ease-linear group-data-[collapsible=icon]/sidebar:left-2.5",
                                isActive && "text-primary",
                            )}
                        />
                        <span
                            className={cn(
                                "ml-10 flex-1 truncate text-base font-medium leading-none transition-opacity duration-150 ease-out group-data-[collapsible=icon]/sidebar:pointer-events-none group-data-[collapsible=icon]/sidebar:opacity-0",
                                hasMentions && !isActive && "font-semibold",
                            )}
                        >
                            {inboxLabel}
                        </span>
                        {hasMentions && (
                            <NotificationBadge
                                count={mentionCount}
                                size="default"
                                className="group-data-[collapsible=icon]/sidebar:hidden"
                                aria-label={t("inbox.mentionCount", {
                                    defaultValue: "{{count}} unread mentions",
                                    defaultValue_one: "{{count}} unread mention",
                                    count: mentionCount,
                                })}
                            />
                        )}
                    </SidebarMenuButton>
                </TooltipTrigger>
                <CollapsedSidebarTooltipContent>{inboxLabel}</CollapsedSidebarTooltipContent>
            </Tooltip>
        </SidebarMenuItem>
    );
}

function NewChatRow({ onNewChatClick }: { onNewChatClick: () => void }) {
    const { t } = useTranslation();

    return (
        <SidebarMenuItem>
            <Tooltip>
                <TooltipTrigger asChild>
                    <SidebarMenuButton
                        type="button"
                        onClick={onNewChatClick}
                        aria-label={t("roomList.newChat", { defaultValue: "New chat" })}
                        className={cn(
                            "relative mx-2 h-10 w-[calc(100%-1rem)] justify-start gap-2 rounded-md px-2 text-muted-foreground transition-[width,margin,height] duration-200 ease-linear",
                            "group-data-[collapsible=icon]/sidebar:mx-auto group-data-[collapsible=icon]/sidebar:h-10 group-data-[collapsible=icon]/sidebar:w-10 group-data-[collapsible=icon]/sidebar:justify-center group-data-[collapsible=icon]/sidebar:px-0",
                        )}
                    >
                        <span
                            className={cn(
                                "absolute top-1/2 flex shrink-0 -translate-y-1/2 items-center justify-center rounded-full bg-muted/40 transition-[left,width,height] duration-200 ease-linear",
                                "left-2 size-8 group-data-[collapsible=icon]/sidebar:left-1",
                            )}
                        >
                            <Plus
                                className="h-4 w-4 transition-[width,height] duration-200 ease-linear"
                            />
                        </span>
                        <span className="ml-10 flex-1 truncate group-data-[collapsible=icon]/sidebar:hidden">
                            {t("roomList.newChat", { defaultValue: "New chat" })}
                        </span>
                    </SidebarMenuButton>
                </TooltipTrigger>
                <CollapsedSidebarTooltipContent>{t("roomList.newChat", { defaultValue: "New chat" })}</CollapsedSidebarTooltipContent>
            </Tooltip>
        </SidebarMenuItem>
    );
}

export function RoomListBody({
    isHomeMode,
    rooms,
    activeRoomId,
    showRoomAvatars,
    directPartnersByRoomKey,
    isSidebarCollapsed = false,
    statusMessage,
    highlightQuery,
    onInboxClick,
    isInboxActive = false,
    inboxMentionCount = 0,
    onNewChatClick,
    joinedVoiceRoomId,
    joiningVoiceRoomId,
    voiceParticipantsByRoomId,
    ownUserId,
    onSelect,
    enableRoomContextActions = false,
}: {
    isHomeMode: boolean;
    rooms: RoomSummary[];
    activeRoomId: string | null;
    showRoomAvatars: boolean;
    directPartnersByRoomKey?: Record<string, MemberInfo | null>;
    isSidebarCollapsed?: boolean;
    statusMessage?: string | null;
    highlightQuery?: string;
    onInboxClick?: () => void;
    isInboxActive?: boolean;
    inboxMentionCount?: number;
    onNewChatClick?: () => void;
    joinedVoiceRoomId?: string | null;
    joiningVoiceRoomId?: string | null;
    voiceParticipantsByRoomId?: Record<string, VoiceSidebarParticipant[]>;
    ownUserId?: string | null;
    onSelect: (roomId: string) => void;
    enableRoomContextActions?: boolean;
}) {
    const { t } = useTranslation();
    const roomsOpen = useRoomListSectionsStore((state) => state.roomsOpen);
    const voiceOpen = useRoomListSectionsStore((state) => state.voiceOpen);
    const toggleRoomsOpen = useRoomListSectionsStore((state) => state.toggleRoomsOpen);
    const toggleVoiceOpen = useRoomListSectionsStore((state) => state.toggleVoiceOpen);

    const showSectionHeaders = !isHomeMode;
    const directLayout = isHomeMode ? "large" : "compact";
    const listItems = useMemo<RoomListItem[]>(() => {
        const items: RoomListItem[] = [];

        if (isHomeMode) {
            if (onInboxClick) {
                items.push({ kind: "inbox", key: "inbox" });
                items.push({ kind: "separator", key: "separator:inbox-directs" });
            }

            if (rooms.length === 0) {
                items.push({
                    kind: "empty",
                    key: "empty-directs",
                    message: statusMessage ?? t("roomList.empty.directMessages", { defaultValue: "No direct messages yet." }),
                });
            }

            for (const room of rooms) {
                items.push({ kind: "room", key: `room:${room.client_id}:${room.room_id}`, room });
            }

            if (onNewChatClick) {
                items.push({ kind: "new-chat", key: "new-chat" });
            }
        } else {
            const chatRooms = rooms.filter((room) => room.room_type === RoomType.Default);
            const voiceRooms = rooms.filter((room) => room.room_type === RoomType.VoipRoom);

            if (rooms.length === 0) {
                items.push({
                    kind: "empty",
                    key: "empty-rooms",
                    message: statusMessage ?? t("roomList.empty.rooms", { defaultValue: "No rooms here yet." }),
                });
            }

            if (chatRooms.length > 0) {
                if (showSectionHeaders) {
                    items.push({ kind: "section", key: "section:rooms", label: t("roomList.sections.rooms", { defaultValue: "Rooms" }), section: "rooms" });
                }
                if (roomsOpen) {
                    for (const room of chatRooms) {
                        items.push({ kind: "room", key: `room:${room.client_id}:${room.room_id}`, room, section: "rooms" });
                    }
                }
            }

            if (voiceRooms.length > 0) {
                if (chatRooms.length > 0) {
                    items.push({ kind: "separator", key: "separator:rooms-voice" });
                }
                if (showSectionHeaders) {
                    items.push({ kind: "section", key: "section:voice", label: t("roomList.sections.voice", { defaultValue: "Voice" }), section: "voice" });
                }
                if (voiceOpen) {
                    for (const room of voiceRooms) {
                        items.push({ kind: "room", key: `room:${room.client_id}:${room.room_id}`, room, section: "voice" });
                    }
                }
            }
        }

        items.push({ kind: "spacer", key: "spacer" });
        return items;
    }, [isHomeMode, onInboxClick, onNewChatClick, rooms, roomsOpen, showSectionHeaders, statusMessage, t, voiceOpen]);

    const renderItem = (item: RoomListItem) => {
        switch (item.kind) {
            case "inbox":
                return (
                    <InboxRow
                        key={item.key}
                        isActive={isInboxActive}
                        mentionCount={inboxMentionCount}
                        onInboxClick={onInboxClick!}
                    />
                );
            case "empty":
                return (
                    <p key={item.key} className="px-4 py-8 text-center text-xs text-muted-foreground">
                        {item.message}
                    </p>
                );
            case "section": {
                const isOpen = item.section === "rooms" ? roomsOpen : voiceOpen;
                const toggle = item.section === "rooms" ? toggleRoomsOpen : toggleVoiceOpen;

                return (
                    <RoomSectionHeader
                        key={item.key}
                        label={item.label}
                        section={item.section}
                        isOpen={isOpen}
                        onToggle={toggle}
                    />
                );
            }
            case "separator":
                return <RoomSectionSeparator key={item.key} />;
            case "room":
                return (
                    <RoomRow
                        key={item.key}
                        room={item.room}
                        isActive={activeRoomId === item.room.room_id}
                        showRoomAvatars={showRoomAvatars}
                        directPartner={directPartnersByRoomKey?.[directRoomPartnerKey(item.room)] ?? null}
                        directLayout={directLayout}
                        nameHighlightQuery={highlightQuery}
                        isJoinedVoiceRoom={joinedVoiceRoomId === item.room.room_id}
                        isJoiningVoiceRoom={joiningVoiceRoomId === item.room.room_id}
                        joinedVoiceParticipants={voiceParticipantsByRoomId?.[item.room.room_id]}
                        ownUserId={ownUserId}
                        onSelect={() => onSelect(item.room.room_id)}
                        enableRoomContextActions={enableRoomContextActions}
                    />
                );
            case "new-chat":
                return (
                    <NewChatRow
                        key={item.key}
                        onNewChatClick={onNewChatClick!}
                    />
                );
            case "spacer":
                return <div key={item.key} className="h-2" />;
        }
    };

    return (
        <CollapsedSidebarTooltipContext.Provider value={isSidebarCollapsed}>
            <TooltipProvider>
                <div className={cn(
                    "min-h-0 flex-1 overflow-y-auto overflow-x-hidden py-1 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-muted hover:scrollbar-thumb-muted-foreground/40",
                    sidebarItemStackClassName,
                )}>
                    {listItems.map(renderItem)}
                </div>
            </TooltipProvider>
        </CollapsedSidebarTooltipContext.Provider>
    );
}
