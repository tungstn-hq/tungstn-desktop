/**
 * Space/account sidebar — narrow 70px icon strip on the far left.
 *
 * Structure (top → bottom):
 *   Home button → optional Other rooms meta-space → separator → spaces (scrollable) → (+) add button
 *
 * Visual spec:
 *  - Icons are square with rounded-xl corners (idle) → rounded-2xl on hover/active.
 *  - Active space: 2px outline in `foreground/75` colour.
 *  - Mention/highlight: red badge top-right with count (capped at "99+").
 *  - Left indicator: unread dot → medium hover/focus pill → full active pill.
 *  - Direct-message unread state is aggregated onto the Home button.
 */

import { useCallback } from "react";
import { List, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Sortable, SortableContent, SortableItem } from "@/components/ui/sortable";
import { TungstnMark } from "@/components/ui/tungstn-mark";
import { TooltipProvider } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useSpaceStore } from "@/stores/space-store";
import { useRoomStore } from "@/stores/room-store";
import { setSpaceOrder } from "@/core/bridge/spaces";
import { useNavigationStore } from "@/features/navigation";
import { useClientStore } from "@/stores/client-store";
import type { SpaceRailGroup } from "@/core/types";
import {
    navigationRoomScopeKey,
    resolveRememberedRoomForNavigationScope,
    type NavigationRoomScope,
} from "@/lib/navigation-room-memory";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { useNavigationMemoryStore } from "@/stores/navigation-memory-store";
import { SpaceContextMenu, useSpaceRailHierarchy } from "@/features/spaces";
import {
    formatHomeUnreadCount,
    HomeUnreadBadge,
    NavIcon,
    RailStateIndicator,
    RailTooltip,
    SPACE_RAIL_BUTTON_TRANSITION_CLASS,
    SpaceRailReorderHandle,
    SPACE_RAIL_ITEM_GAP_CLASS,
    SPACE_RAIL_ITEM_CLASS,
    SPACE_RAIL_PADDING_CLASS,
    SystemRailIcon,
} from "./sidebar/rail-items";
import { SpaceRailFolder } from "./sidebar/space-rail-folder";
import { useSpaceRailExpansion } from "./sidebar/use-space-rail-expansion";

const NO_UNREAD = { unread: 0, highlights: 0 };
const NO_GROUPS: SpaceRailGroup[] = [];

// ── Sidebar ───────────────────────────────────────────────

export interface SidebarProps {
    onJoinClick?: () => void;
    onSettingsClick?: () => void;
}

export function Sidebar({ onJoinClick }: SidebarProps) {
    const { t } = useTranslation();
    const activeClientId = useClientStore((s) => s.activeClientId);
    const activeSpaceId = useSpaceStore((s) => s.activeSpaceId);
    const activeMetaSpace = useSpaceStore((s) => s.activeMetaSpace);
    const setActiveSpace = useSpaceStore((s) => s.setActiveSpace);
    const setActiveOtherRooms = useSpaceStore((s) => s.setActiveOtherRooms);

    const setActiveRoom = useRoomStore((s) => s.setActiveRoom);
    const rememberLastOpenRoom = usePreference<boolean>(preferenceKeys.rememberLastOpenRoom, true);
    const rail = useSpaceRailHierarchy(activeClientId);
    const railGeneration = rail?.generation;
    const railGroups = rail?.groups ?? NO_GROUPS;
    const badges = rail?.badge_snapshot.badges;
    const spaceNotifications = badges?.space_notifications;
    const homeUnread = badges?.home ?? NO_UNREAD;
    const otherRoomsUnread = badges?.other_rooms ?? NO_UNREAD;
    const { expandedGroupIds, toggleGroup } = useSpaceRailExpansion(railGroups, activeSpaceId);

    const homeIsActive = activeSpaceId === null && activeMetaSpace !== "otherRooms";
    const otherRoomsIsActive = activeMetaSpace === "otherRooms";
    const showOtherRooms = badges?.has_other_rooms || otherRoomsIsActive;
    const homeHasUnread = homeUnread.unread > 0 || homeUnread.highlights > 0;
    const homeLabel = t("roomList.sidebar.home", { defaultValue: "Messages" });
    const otherRoomsLabel = t("roomList.sidebar.otherRooms", { defaultValue: "Other rooms" });
    const joinLabel = t("roomList.sidebar.joinOrCreate", { defaultValue: "Join or Create" });
    const homeUnreadDisplay = formatHomeUnreadCount(homeUnread.unread);
    const homeTitle = homeHasUnread
        ? t("roomList.sidebar.homeUnread", {
            defaultValue: "{{label}} ({{displayCount}} unread)",
            label: homeLabel,
            displayCount: homeUnreadDisplay,
        })
        : homeLabel;
    const restoreRoomForScope = (scope: NavigationRoomScope): string | null => {
        if (!rememberLastOpenRoom.value) return null;
        const rememberedRoomId =
            useNavigationMemoryStore.getState().lastRoomByScope[navigationRoomScopeKey(scope)] ?? null;
        const { spaces, roomFilters } = useSpaceStore.getState();
        return resolveRememberedRoomForNavigationScope(
            scope,
            rememberedRoomId,
            useRoomStore.getState().rooms,
            spaces,
            roomFilters,
        );
    };
    const openHome = () => {
        if (homeIsActive) {
            if (useRoomStore.getState().activeRoomId !== null) {
                useNavigationStore.getState().showInbox();
            }
            return;
        }
        const roomId = activeClientId
            ? restoreRoomForScope({ kind: "home", clientId: activeClientId })
            : null;
        setActiveSpace(null);
        setActiveRoom(roomId);
    };
    const openOtherRooms = () => {
        const roomId = activeClientId
            ? restoreRoomForScope({ kind: "otherRooms", clientId: activeClientId })
            : null;
        setActiveOtherRooms();
        setActiveRoom(roomId);
    };
    const openSpace = (spaceId: string) => {
        const roomId = activeClientId
            ? restoreRoomForScope({ kind: "space", clientId: activeClientId, spaceId })
            : null;
        setActiveSpace(spaceId);
        setActiveRoom(roomId);
    };
    const handleRailGroupsChange = useCallback(
        (nextGroups: SpaceRailGroup[]) => {
            if (!activeClientId || railGeneration === undefined) return;
            const orderedSpaceIds = nextGroups.map((group) => group.parent.space_id);
            void setSpaceOrder(activeClientId, orderedSpaceIds, railGeneration).catch((error: unknown) => {
                console.error("Failed to persist space order", error);
            });
        },
        [activeClientId, railGeneration],
    );

    return (
        <TooltipProvider>
            <aside className="flex w-17.5 shrink-0 flex-col items-center bg-transparent py-3">
                {/* === Home === */}
                <div className="group/rail-item relative flex w-full items-center justify-center">
                    <RailStateIndicator
                        isActive={homeIsActive}
                        hasUnread={homeHasUnread}
                    />
                    <RailTooltip label={homeTitle}>
                        <Button
                            type="button"
                            variant="rail"
                            data-active={homeIsActive}
                            aria-current={homeIsActive ? "page" : undefined}
                            onClick={openHome}
                            aria-label={homeTitle}
                            className={cn(
                                "group/rail-button relative h-11 w-11 border p-0",
                                SPACE_RAIL_BUTTON_TRANSITION_CLASS,
                                homeIsActive
                                    ? "rounded-2xl border-primary"
                                    : "rounded-xl border-border/70 bg-card text-primary hover:rounded-2xl",
                            )}
                        >
                            <TungstnMark className="h-6 w-6" />
                            {homeUnread.highlights > 0 && (
                                <HomeUnreadBadge
                                    count={homeUnread.highlights}
                                    corner={homeIsActive ? "squircle" : "circle"}
                                    bordered
                                />
                            )}
                        </Button>
                    </RailTooltip>
                </div>

                {showOtherRooms && (
                    <div className="mt-3 flex w-full items-center justify-center">
                        <SystemRailIcon
                            icon={<List className="h-6 w-6 shrink-0" />}
                            isActive={otherRoomsIsActive}
                            title={otherRoomsLabel}
                            unreadCount={otherRoomsUnread.unread}
                            highlightCount={otherRoomsUnread.highlights}
                            onClick={openOtherRooms}
                        />
                    </div>
                )}

                <div className="my-2 h-px w-8 shrink-0 rounded-full bg-border/70" aria-hidden />

                {/* === Spaces === */}
                <Sortable
                    value={railGroups}
                    getItemValue={(group) => group.parent.space_id}
                    onValueChange={handleRailGroupsChange}
                    orientation="vertical"
                    flatCursor
                >
                    <SortableContent
                        className={cn(
                            "flex w-full flex-1 flex-col overflow-y-auto [scrollbar-width:none]",
                            SPACE_RAIL_PADDING_CLASS,
                            SPACE_RAIL_ITEM_GAP_CLASS,
                        )}
                    >
                        {railGroups.map((group) => {
                            const { parent, children } = group;
                            const isExpanded = expandedGroupIds.has(parent.space_id);
                            const { unread, highlights } = badges?.spaces[parent.space_id] ?? NO_UNREAD;
                            if (children.length === 0) {
                                return (
                                    <SpaceContextMenu key={parent.space_id} space={parent}>
                                        <SortableItem
                                            value={parent.space_id}
                                            asHandle="pointer"
                                            disabled={railGroups.length <= 1}
                                            data-rail-sortable-item
                                            className={cn(SPACE_RAIL_ITEM_CLASS, "relative")}
                                        >
                                            <NavIcon
                                                id={parent.space_id}
                                                name={parent.display_name}
                                                avatarUrl={parent.avatar_url}
                                                clientId={parent.client_id}
                                                isActive={activeSpaceId === parent.space_id}
                                                highlightCount={highlights}
                                                unreadCount={unread}
                                                showUnreadDot={false}
                                                notificationMode={spaceNotifications?.[parent.space_id]?.mode}
                                                onClick={() => openSpace(parent.space_id)}
                                            />
                                            {railGroups.length > 1 && <SpaceRailReorderHandle name={parent.display_name} />}
                                        </SortableItem>
                                    </SpaceContextMenu>
                                );
                            }
                            return (
                                <SortableItem
                                    key={parent.space_id}
                                    value={parent.space_id}
                                    asHandle="pointer"
                                    disabled={railGroups.length <= 1}
                                    data-rail-sortable-item
                                    className="relative flex w-full justify-center"
                                >
                                    <SpaceRailFolder
                                        parent={parent}
                                        children={children}
                                        isExpanded={isExpanded}
                                        activeSpaceId={activeSpaceId}
                                        groupUnread={
                                            badges?.folders[parent.space_id]
                                            ?? { unread: 0, highlights: 0 }
                                        }
                                        unreadBySpaceId={badges?.spaces ?? {}}
                                        notificationsBySpaceId={spaceNotifications}
                                        onToggle={() => toggleGroup(parent.space_id)}
                                        onOpenSpace={openSpace}
                                    />
                                    {railGroups.length > 1 && <SpaceRailReorderHandle name={parent.display_name} />}
                                </SortableItem>
                            );
                        })}
                        {onJoinClick && (
                            <div className={SPACE_RAIL_ITEM_CLASS}>
                                <RailTooltip label={joinLabel}>
                                    <Button
                                        type="button"
                                        variant="rail"
                                        size="icon"
                                        onClick={onJoinClick}
                                        aria-label={joinLabel}
                                        className={cn(
                                            "h-11 w-11 shrink-0 rounded-xl border border-border/70 bg-card text-muted-foreground hover:rounded-2xl",
                                            SPACE_RAIL_BUTTON_TRANSITION_CLASS,
                                        )}
                                    >
                                        <Plus className="h-5 w-5" />
                                    </Button>
                                </RailTooltip>
                            </div>
                        )}
                    </SortableContent>
                </Sortable>
            </aside>
        </TooltipProvider>
    );
}
