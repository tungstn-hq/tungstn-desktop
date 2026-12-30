import { useEffect, useRef, useState, type RefObject } from "react";
import { Pin, Phone, PhoneOff, Search, Shield, ShieldCheck, Spool, Users, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
    SimpleTooltip,
    Tooltip,
    TooltipContent,
    TooltipProvider,
    TooltipTrigger,
} from "@/components/ui/tooltip";
import type { RoomSummary } from "@/core/types";
import { RoomHeaderBar, RoomHeaderLeading, RoomHeaderTitle } from "./room-header-bar";
import { MessageSearch } from "./message-search";
import { RoomNotificationButton } from "./room-notification-button";

const panelToggleClassName = "shrink-0 text-muted-foreground aria-expanded:text-foreground aria-pressed:text-foreground";
const voicePanelToggleClassName =
    "shrink-0 text-muted-foreground hover:text-foreground aria-expanded:bg-accent aria-expanded:text-accent-foreground aria-pressed:bg-accent aria-pressed:text-accent-foreground";

interface VoiceCallControls {
    active: boolean;
    disabled: boolean;
    permissionDenied?: boolean;
    onClick: () => void;
}

interface HeaderPanelControl {
    open: boolean;
    disabled?: boolean;
    button: RefObject<HTMLButtonElement | null>;
    toggle: () => void;
}

interface ThreadHeaderPanelControl extends HeaderPanelControl {
    unreadCount?: number;
    hasMention?: boolean;
}

export type RoomHeaderVariant = "default" | "voice-panel";

interface RoomHeaderProps {
    room: RoomSummary;
    variant?: RoomHeaderVariant;
    showMembers: boolean;
    searchActive: boolean;
    searchQuery: string;
    onToggleMembers: () => void;
    onOpenSettings: () => void;
    onClosePanel?: () => void;
    onSearchQueryChange: (query: string) => void;
    onSearchSubmit: () => void;
    onSearchClose: () => void;
    threads?: ThreadHeaderPanelControl;
    pins?: HeaderPanelControl;
    voiceCallControls?: VoiceCallControls;
}

interface VoicePanelRoomHeaderProps {
    room: RoomSummary;
    encryptionLabel: string;
    showMembers: boolean;
    searchActive: boolean;
    searchQuery: string;
    onToggleMembers: () => void;
    onClosePanel?: () => void;
    onSearchQueryChange: (query: string) => void;
    onSearchSubmit: () => void;
    onSearchClose: () => void;
    threads?: ThreadHeaderPanelControl;
    threadsLabel: string;
    unreadThreadCount: number;
    pins?: HeaderPanelControl;
}

function VoicePanelRoomHeader({
    room,
    encryptionLabel,
    showMembers,
    searchActive,
    searchQuery,
    onToggleMembers,
    onClosePanel,
    onSearchQueryChange,
    onSearchSubmit,
    onSearchClose,
    threads,
    threadsLabel,
    unreadThreadCount,
    pins,
}: VoicePanelRoomHeaderProps) {
    const { t } = useTranslation();
    const [searchExpanded, setSearchExpanded] = useState(false);
    const searchInputRef = useRef<HTMLInputElement>(null);
    const searchButtonRef = useRef<HTMLButtonElement>(null);
    const showCompactSearch = searchExpanded || searchActive || searchQuery.length > 0;

    useEffect(() => {
        setSearchExpanded(false);
    }, [room.room_id]);

    if (showCompactSearch) {
        return (
            <RoomHeaderBar roomId={room.room_id} className="gap-1.5">
                <MessageSearch
                    ref={searchInputRef}
                    active={searchActive}
                    query={searchQuery}
                    onQueryChange={onSearchQueryChange}
                    onSubmit={onSearchSubmit}
                    onClose={() => {
                        onSearchClose();
                        setSearchExpanded(false);
                        requestAnimationFrame(() => searchButtonRef.current?.focus({ preventScroll: true }));
                    }}
                    alwaysShowClear
                    className="w-full flex-1 sm:w-full md:w-full lg:w-full"
                />
            </RoomHeaderBar>
        );
    }

    return (
        <RoomHeaderBar roomId={room.room_id} className="gap-2">
            <RoomHeaderLeading>
                <TooltipProvider>
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <span
                                className="inline-flex shrink-0 items-center justify-center"
                                aria-label={encryptionLabel}
                            >
                                {room.is_encrypted ? (
                                    <ShieldCheck className="h-5 w-5 text-success" strokeWidth={1.75} aria-hidden="true" />
                                ) : (
                                    <Shield className="h-5 w-5 text-muted-foreground/50" strokeWidth={1.75} aria-hidden="true" />
                                )}
                            </span>
                        </TooltipTrigger>
                        <TooltipContent side="bottom">
                            {encryptionLabel}
                        </TooltipContent>
                    </Tooltip>
                </TooltipProvider>
                <div className="min-w-0">
                    <RoomHeaderTitle>
                        {t("voice.room.chatTitle", { defaultValue: "Chat" })}
                    </RoomHeaderTitle>
                    {room.topic && (
                        <p className="truncate text-xs text-muted-foreground">
                            {room.topic}
                        </p>
                    )}
                </div>
            </RoomHeaderLeading>
            <div className="flex shrink-0 items-center gap-0.5">
                <SimpleTooltip content={t("timeline.pins.title", { defaultValue: "Pinned messages" })}>
                    <Button
                        ref={pins?.button}
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className={voicePanelToggleClassName}
                        aria-label={t("timeline.pins.title", { defaultValue: "Pinned messages" })}
                        aria-expanded={pins?.open ?? false}
                        disabled={!pins || pins.disabled}
                        onClick={pins?.toggle}
                    >
                        <Pin className="h-4 w-4" aria-hidden="true" />
                    </Button>
                </SimpleTooltip>
                <SimpleTooltip content={threadsLabel}>
                    <Button
                        ref={threads?.button}
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className={cn(voicePanelToggleClassName, "relative")}
                        aria-label={threadsLabel}
                        aria-expanded={threads?.open ?? false}
                        disabled={!threads || threads.disabled}
                        onClick={threads?.toggle}
                    >
                        <Spool className="h-4 w-4" aria-hidden="true" />
                        {unreadThreadCount > 0 && (
                            <span
                                aria-hidden="true"
                                data-thread-unread-dot=""
                                data-mention={threads?.hasMention ? "true" : undefined}
                                className={cn(
                                    "pointer-events-none absolute right-1 top-1 size-1.5 rounded-full ring-2 ring-background",
                                    threads?.hasMention ? "bg-destructive" : "bg-primary",
                                )}
                            />
                        )}
                    </Button>
                </SimpleTooltip>
                <RoomNotificationButton
                    room={room}
                    size="icon-sm"
                    iconClassName="h-4 w-4"
                    className={voicePanelToggleClassName}
                />
                <SimpleTooltip content={t("timeline.roomHeader.actions.toggleMemberList", { defaultValue: "Toggle member list" })}>
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        onClick={onToggleMembers}
                        className={voicePanelToggleClassName}
                        aria-label={t("timeline.roomHeader.actions.toggleMemberList", { defaultValue: "Toggle member list" })}
                        aria-pressed={showMembers}
                    >
                        <Users className="h-4 w-4" aria-hidden="true" />
                    </Button>
                </SimpleTooltip>
                <SimpleTooltip content={t("timeline.search.placeholder", { defaultValue: "Search messages" })}>
                    <Button
                        ref={searchButtonRef}
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        data-command-target="message-search"
                        onClick={() => {
                            setSearchExpanded(true);
                            requestAnimationFrame(() => searchInputRef.current?.focus({ preventScroll: true }));
                        }}
                        className={voicePanelToggleClassName}
                        aria-label={t("timeline.search.placeholder", { defaultValue: "Search messages" })}
                        aria-expanded={false}
                    >
                        <Search className="h-4 w-4" aria-hidden="true" />
                    </Button>
                </SimpleTooltip>
                {onClosePanel && (
                    <>
                        <div className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
                        <SimpleTooltip content={t("voice.room.hideChat", { defaultValue: "Hide chat" })}>
                            <Button
                                type="button"
                                variant="ghost"
                                size="icon-sm"
                                onClick={onClosePanel}
                                className="shrink-0 text-muted-foreground hover:text-foreground"
                                aria-label={t("voice.room.hideChat", { defaultValue: "Hide chat" })}
                            >
                                <X className="h-4 w-4" aria-hidden="true" />
                            </Button>
                        </SimpleTooltip>
                    </>
                )}
            </div>
        </RoomHeaderBar>
    );
}

export function RoomHeader({
    room,
    variant = "default",
    showMembers,
    searchActive,
    searchQuery,
    onToggleMembers,
    onOpenSettings,
    onClosePanel,
    onSearchQueryChange,
    onSearchSubmit,
    onSearchClose,
    voiceCallControls,
    threads,
    pins,
}: RoomHeaderProps) {
    const { t } = useTranslation();
    const encryptionLabel = room.is_encrypted
        ? t("timeline.roomHeader.encryption.encrypted", { defaultValue: "End-to-end encrypted room" })
        : t("timeline.roomHeader.encryption.notEncrypted", { defaultValue: "Not encrypted" });
    let voiceCallLabel: string = t("voice.controls.startCall", { defaultValue: "Start voice call" });
    if (voiceCallControls?.active) {
        voiceCallLabel = t("voice.controls.leaveCall", { defaultValue: "Leave voice call" });
    } else if (voiceCallControls?.permissionDenied) {
        voiceCallLabel = t("voice.preJoin.noPermission", {
            defaultValue: "Your role does not have permission to join voice in this room.",
        });
    }
    const unreadThreadCount = threads?.unreadCount ?? 0;
    let threadsLabel: string = t("timeline.threads.title", { defaultValue: "Threads" });
    if (unreadThreadCount > 0) {
        threadsLabel = threads?.hasMention
            ? t("timeline.threads.titleUnreadMention", {
                count: unreadThreadCount,
                defaultValue: "Threads ({{count}} unread, includes mentions)",
                defaultValue_other: "Threads ({{count}} unread, includes mentions)",
            })
            : t("timeline.threads.titleUnread", {
                count: unreadThreadCount,
                defaultValue: "Threads ({{count}} unread)",
                defaultValue_other: "Threads ({{count}} unread)",
            });
    }

    if (variant === "voice-panel") {
        return (
            <VoicePanelRoomHeader
                room={room}
                encryptionLabel={encryptionLabel}
                showMembers={showMembers}
                searchActive={searchActive}
                searchQuery={searchQuery}
                onToggleMembers={onToggleMembers}
                onClosePanel={onClosePanel}
                onSearchQueryChange={onSearchQueryChange}
                onSearchSubmit={onSearchSubmit}
                onSearchClose={onSearchClose}
                threads={threads}
                threadsLabel={threadsLabel}
                unreadThreadCount={unreadThreadCount}
                pins={pins}
            />
        );
    }

    return (
        <RoomHeaderBar roomId={room.room_id}>
            <RoomHeaderLeading>
                <TooltipProvider>
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <span
                                className="inline-flex shrink-0 items-center justify-center"
                                aria-label={encryptionLabel}
                            >
                                {room.is_encrypted ? (
                                    <ShieldCheck className="h-5 w-5 text-success" strokeWidth={1.75} aria-hidden="true" />
                                ) : (
                                    <Shield className="h-5 w-5 text-muted-foreground/50" strokeWidth={1.75} aria-hidden="true" />
                                )}
                            </span>
                        </TooltipTrigger>
                        <TooltipContent side="bottom">
                            {encryptionLabel}
                        </TooltipContent>
                    </Tooltip>
                </TooltipProvider>
                <div className="relative grid min-w-0">
                    {/* Span both rows to place the tooltip below the topic, centered on the name. */}
                    <SimpleTooltip
                        content={t("timeline.roomHeader.actions.openSettings", { defaultValue: "Open room settings" })}
                        side="bottom"
                    >
                        <Button
                            type="button"
                            variant="ghost"
                            size="inline"
                            onClick={onOpenSettings}
                            className="group col-start-1 row-span-2 row-start-1 grid min-w-0 max-w-full grid-rows-subgrid justify-self-start gap-0 text-left after:absolute after:inset-0 hover:bg-transparent hover:text-foreground"
                        >
                            <RoomHeaderTitle>
                                <span className="block truncate underline-offset-4 group-hover:underline group-focus-visible:underline">
                                    {room.display_name}
                                </span>
                            </RoomHeaderTitle>
                        </Button>
                    </SimpleTooltip>
                    {room.topic && (
                        <p className="pointer-events-none col-start-1 row-start-2 truncate text-xs text-muted-foreground">
                            {room.topic}
                        </p>
                    )}
                </div>
            </RoomHeaderLeading>
            <SimpleTooltip content={t("timeline.pins.title", { defaultValue: "Pinned messages" })}>
                <Button ref={pins?.button} type="button" variant="ghost" size="icon-md"
                    className={panelToggleClassName}
                    aria-label={t("timeline.pins.title", { defaultValue: "Pinned messages" })}
                    aria-expanded={pins?.open ?? false}
                    disabled={!pins || pins.disabled}
                    onClick={pins?.toggle}>
                    <Pin className="h-5 w-5" aria-hidden="true" />
                </Button>
            </SimpleTooltip>
            <SimpleTooltip content={threadsLabel}>
                <Button ref={threads?.button} type="button" variant="ghost" size="icon-md"
                    className={cn(panelToggleClassName, "relative")}
                    aria-label={threadsLabel}
                    aria-expanded={threads?.open ?? false}
                    disabled={!threads || threads.disabled}
                    onClick={threads?.toggle}>
                    <Spool className="h-5 w-5" aria-hidden="true" />
                    {unreadThreadCount > 0 && (
                        <span
                            aria-hidden="true"
                            data-thread-unread-dot=""
                            data-mention={threads?.hasMention ? "true" : undefined}
                            className={cn(
                                "pointer-events-none absolute right-1 top-1 size-2 rounded-full ring-2 ring-background",
                                threads?.hasMention ? "bg-destructive" : "bg-primary",
                            )}
                        />
                    )}
                </Button>
            </SimpleTooltip>
            {voiceCallControls && (() => {
                const voiceCallButton = (
                    <Button
                        type="button"
                        variant="ghost"
                        size="icon-md"
                        disabled={voiceCallControls.disabled}
                        onClick={voiceCallControls.onClick}
                        className="shrink-0 text-muted-foreground transition-none"
                        aria-label={voiceCallLabel}
                    >
                        <span className="flex h-full items-center justify-center">
                            {voiceCallControls.active ? (
                                <PhoneOff className="h-4 w-4 text-destructive" aria-hidden="true" />
                            ) : (
                                <Phone className="h-4 w-4" aria-hidden="true" />
                            )}
                        </span>
                    </Button>
                );

                return (
                    <SimpleTooltip content={voiceCallLabel}>
                        {voiceCallControls.disabled ? (
                            <span className="inline-flex" tabIndex={0}>
                                {voiceCallButton}
                            </span>
                        ) : (
                            voiceCallButton
                        )}
                    </SimpleTooltip>
                );
            })()}
            <RoomNotificationButton
                room={room}
                size="icon-md"
                iconClassName="h-5 w-5"
                className={panelToggleClassName}
            />
            <SimpleTooltip content={t("timeline.roomHeader.actions.toggleMemberList", { defaultValue: "Toggle member list" })}>
                <Button
                    type="button"
                    variant="ghost"
                    size="icon-md"
                    onClick={onToggleMembers}
                    className={panelToggleClassName}
                    aria-label={t("timeline.roomHeader.actions.toggleMemberList", { defaultValue: "Toggle member list" })}
                    aria-pressed={showMembers}
                >
                    <Users className="h-5 w-5" aria-hidden="true" />
                </Button>
            </SimpleTooltip>
            <MessageSearch
                active={searchActive}
                query={searchQuery}
                onQueryChange={onSearchQueryChange}
                onSubmit={onSearchSubmit}
                onClose={onSearchClose}
            />
        </RoomHeaderBar>
    );
}
