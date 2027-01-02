import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { SearchField } from "@/components/search-field";
import { RoomType } from "@/core/types";
import { fetchRoomPermissions, getCachedRoomPermissions } from "@/features/permissions";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { useVoiceStore } from "@/features/voice";
import { useDirectRoomPartners } from "@/features/direct-messages";
import { useInboxMentionCount } from "@/features/inbox";
import { useNavigationStore } from "@/features/navigation";
import { useClientStore } from "@/stores/client-store";
import { workspaceGeneration } from "@/stores/workspace-generation";
import {
    buildRoomUpgradeIndex,
    collectKnownSpaceRoomIds,
    findSpaceFilterForRoom,
    filterCurrentRooms,
    resolveCurrentSpaceId,
    resolveSpaceFilterRoomIds,
} from "@/lib/room-upgrades";
import { EMPTY_ORDER, HOME_ORDER_KEY, OTHER_ROOMS_ORDER_KEY, useRoomOrderStore } from "@/stores/room-order-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { useClientSyncStatusStore } from "@/stores/client-sync-status-store";
import { filterByFuzzyQuery } from "@/shared/fuzzy-filter";
import {
    Sidebar as AppSidebar,
    SidebarContent,
    SidebarRail,
    useSidebar,
} from "@/components/ui/sidebar";
import {
    isVisibleRoom,
    RoomListBody,
    RoomListHeader,
    sortWithCache,
} from "./room-list-sections";
import {
    selectVoiceParticipantsState,
    useVoiceParticipants,
} from "./room-list/use-voice-participants";
import { useVoipPermissionsWarm } from "./room-list/use-voip-permissions-warm";
import { useSpaceWarmingContext } from "../model/use-space-warming-context";

export interface RoomListProps {
    onNewChatClick?: () => void;
    footer?: ReactNode;
}

export function RoomList({
    onNewChatClick,
    footer,
}: RoomListProps) {
    const { t } = useTranslation();
    const allRooms = useRoomStore((s) => s.rooms);
    const activeRoomId = useRoomStore((s) => s.activeRoomId);
    const setActiveRoom = useRoomStore((s) => s.setActiveRoom);
    const setActiveSpace = useSpaceStore((s) => s.setActiveSpace);
    const spaces = useSpaceStore((s) => s.spaces);
    const roomFilters = useSpaceStore((s) => s.roomFilters);
    const activeSpaceId = useSpaceStore((s) => s.activeSpaceId);
    const activeMetaSpace = useSpaceStore((s) => s.activeMetaSpace);
    const showRoomAvatars = usePreference(preferenceKeys.showRoomAvatars, true);
    const automaticallyOpenSpace = usePreference<boolean>(preferenceKeys.automaticallyOpenSpace, true);
    const voiceParticipantsState = useVoiceStore(useShallow(selectVoiceParticipantsState));
    const joinRoom = useVoiceStore((s) => s.joinRoom);
    const myProfile = useClientStore((s) => s.myProfile);
    const activeClientId = useClientStore((s) => s.activeClientId);
    const syncStatus = useClientSyncStatusStore((s) =>
        activeClientId ? s.statuses[activeClientId] ?? null : null,
    );
    const { state: sidebarState } = useSidebar();
    const isSidebarCollapsed = sidebarState === "collapsed";
    const [searchQueries, setSearchQueries] = useState<Record<string, string>>({});

    const activeSpace = useMemo(
        () => spaces.find((space) => space.client_id === activeClientId && space.space_id === activeSpaceId) ?? null,
        [spaces, activeClientId, activeSpaceId],
    );
    const roomUpgradeIndex = useMemo(() => buildRoomUpgradeIndex(allRooms), [allRooms]);
    const currentRooms = useMemo(() => filterCurrentRooms(allRooms.filter((room) => room.client_id === activeClientId)), [activeClientId, allRooms]);

    const syncOrder = useRoomOrderStore((s) => s.syncOrder);
    const homeOrderKey = activeClientId ? `${activeClientId}:${HOME_ORDER_KEY}` : HOME_ORDER_KEY;
    const homeCache = useRoomOrderStore((s) => s.orderBySpace[homeOrderKey] ?? EMPTY_ORDER);
    const otherRoomsOrderKey = activeClientId ? `${activeClientId}:${OTHER_ROOMS_ORDER_KEY}` : OTHER_ROOMS_ORDER_KEY;
    const otherRoomsCache = useRoomOrderStore((s) => s.orderBySpace[otherRoomsOrderKey] ?? EMPTY_ORDER);
    const spaceOrderKey = activeClientId
        ? `${activeClientId}:${activeSpaceId ?? HOME_ORDER_KEY}`
        : (activeSpaceId ?? HOME_ORDER_KEY);
    const spaceCache = useRoomOrderStore((s) => s.orderBySpace[spaceOrderKey] ?? EMPTY_ORDER);

    const homeRooms = useMemo(
        () =>
            sortWithCache(
                currentRooms.filter((room) => room.is_direct && room.room_type === RoomType.Default),
                homeCache,
            ),
        [currentRooms, homeCache],
    );

    useEffect(() => {
        if (homeRooms.length > 0) syncOrder(homeOrderKey, homeRooms.map((room) => room.room_id));
    }, [homeOrderKey, homeRooms, syncOrder]);

    const knownSpaceRoomIds = useMemo(
        () => collectKnownSpaceRoomIds(roomFilters, roomUpgradeIndex),
        [roomFilters, roomUpgradeIndex],
    );

    const otherRooms = useMemo(
        () =>
            sortWithCache(
                currentRooms
                    .filter((room) => !room.is_direct)
                    .filter((room) => !knownSpaceRoomIds.has(room.room_id))
                    .filter(isVisibleRoom),
                otherRoomsCache,
            ),
        [currentRooms, knownSpaceRoomIds, otherRoomsCache],
    );

    useEffect(() => {
        if (otherRooms.length > 0) syncOrder(otherRoomsOrderKey, otherRooms.map((room) => room.room_id));
    }, [otherRooms, otherRoomsOrderKey, syncOrder]);

    const spaceRooms = useMemo(() => {
        if (!activeSpace) return [];
        const childRoomIds = new Set(resolveSpaceFilterRoomIds(
            roomFilters,
            activeSpace.client_id,
            activeSpace.space_id,
            roomUpgradeIndex,
        ));
        return sortWithCache(
            currentRooms.filter((room) => childRoomIds.has(room.room_id)).filter(isVisibleRoom),
            spaceCache,
        );
    }, [activeSpace, currentRooms, roomFilters, roomUpgradeIndex, spaceCache]);

    useEffect(() => {
        if (activeSpaceId && spaceRooms.length > 0) {
            syncOrder(spaceOrderKey, spaceRooms.map((room) => room.room_id));
        }
    }, [activeSpaceId, spaceOrderKey, spaceRooms, syncOrder]);

    const isOtherRoomsMode = activeMetaSpace === "otherRooms";
    const isHomeMode = activeSpaceId === null && !isOtherRoomsMode;
    const inboxMentionCount = useInboxMentionCount();
    const isInboxActive = isHomeMode && activeRoomId === null;
    const handleOpenInbox = () => {
        selectRequestIdRef.current += 1;
        useNavigationStore.getState().showInbox();
    };
    const visibleRooms = isHomeMode ? homeRooms : isOtherRoomsMode ? otherRooms : spaceRooms;
    let activeSearchScope: string | null = null;
    if (isHomeMode) {
        activeSearchScope = `${activeClientId ?? "unknown"}:home`;
    } else if (isOtherRoomsMode) {
        activeSearchScope = `${activeClientId ?? "unknown"}:otherRooms`;
    }
    const activeSearchQuery = activeSearchScope ? searchQueries[activeSearchScope] ?? "" : "";
    const appliedSearchQuery = isSidebarCollapsed ? "" : activeSearchQuery;
    const filteredVisibleRooms = useMemo(
        () => activeSearchScope
            ? filterByFuzzyQuery(visibleRooms, appliedSearchQuery, (room) => room.display_name)
            : visibleRooms,
        [activeSearchScope, appliedSearchQuery, visibleRooms],
    );
    const roomListStatusMessage = useMemo(() => {
        if (!activeClientId || syncStatus?.room_list.kind === "Loaded") return null;

        switch (syncStatus?.lifecycle) {
            case "Offline":
                return t("roomList.sync.offline", { defaultValue: "Waiting for Matrix connection." });
            case "Recovering":
                return t("roomList.sync.recovering", { defaultValue: "Reconnecting to Matrix..." });
            case "Error":
            case "Terminated":
                return t("roomList.sync.unavailable", { defaultValue: "Room sync is unavailable." });
            default:
                return t("roomList.sync.loading", { defaultValue: "Loading rooms..." });
        }
    }, [activeClientId, syncStatus, t]);
    const displayedRoomListStatusMessage = (
        visibleRooms.length > 0 && filteredVisibleRooms.length === 0
            ? t("roomList.search.noResults", { defaultValue: "No matching rooms." })
            : roomListStatusMessage
    );
    const {
        joinedVoiceRoomId,
        joiningVoiceRoomId,
        voiceParticipantsByRoomId,
    } = useVoiceParticipants({ visibleRooms, voiceState: voiceParticipantsState, myProfile });
    useVoipPermissionsWarm(filteredVisibleRooms, { enabled: Boolean(activeClientId) });
    useSpaceWarmingContext();
    const oneOnOneDirectRooms = useMemo(
        () => isHomeMode ? homeRooms.filter((room) => room.is_direct && room.member_count === 2) : [],
        [homeRooms, isHomeMode],
    );
    const directPartnersByRoomKey = useDirectRoomPartners(oneOnOneDirectRooms, myProfile?.user_id);
    const selectRequestIdRef = useRef(0);

    useEffect(() => () => {
        selectRequestIdRef.current += 1;
    }, []);

    const handleSelectRoom = (roomId: string) => {
        const requestId = ++selectRequestIdRef.current;
        const room = currentRooms.find((entry) => entry.room_id === roomId) ?? null;
        if (isHomeMode && automaticallyOpenSpace.value) {
            const parentFilter = activeClientId
                ? findSpaceFilterForRoom(roomFilters, activeClientId, roomId, roomUpgradeIndex)
                : null;
            const parentSpace = parentFilter
                ? spaces.find((space) =>
                    space.client_id === parentFilter.client_id
                    && space.space_id === parentFilter.space_id,
                ) ?? null
                : null;
            setActiveSpace(parentSpace ? resolveCurrentSpaceId(parentSpace.space_id, spaces) : null);
        }
        setActiveRoom(roomId);
        if (
            room?.room_type === RoomType.VoipRoom
            && !room.upgrade.successor_room_id
            && room.room_id !== joinedVoiceRoomId
            && room.room_id !== joiningVoiceRoomId
        ) {
            const cached = getCachedRoomPermissions(room.client_id, room.room_id);
            if (cached?.status === "ready") {
                if (cached.value.can_join_voice) {
                    void joinRoom(room.client_id, room.room_id);
                }
                return;
            }
            const startGeneration = workspaceGeneration();
            void fetchRoomPermissions(room.client_id, room.room_id).then((entry) => {
                const liveRoomState = useRoomStore.getState();
                const liveRoom = liveRoomState.rooms.find(
                    (candidate) =>
                        candidate.client_id === room.client_id
                        && candidate.room_id === room.room_id,
                );
                if (
                    selectRequestIdRef.current !== requestId
                    || workspaceGeneration() !== startGeneration
                    || liveRoomState.activeRoomId !== room.room_id
                    || Boolean(liveRoom?.upgrade.successor_room_id)
                ) {
                    return;
                }
                if (
                    entry.status !== "ready"
                    || !entry.value.can_join_voice
                    || getCachedRoomPermissions(room.client_id, room.room_id) !== entry
                ) {
                    return;
                }
                const liveVoice = selectVoiceParticipantsState(useVoiceStore.getState());
                if (
                    room.room_id === liveVoice.joinedRoomId
                    || room.room_id === liveVoice.joiningRoomId
                ) {
                    return;
                }
                void joinRoom(room.client_id, room.room_id);
            });
        }
    };

    return (
        <AppSidebar
            collapsible="icon"
            className="w-[var(--panel-size,var(--sidebar-width))] border-r border-border bg-card text-card-foreground data-[resizing=true]:transition-none"
        >
            <RoomListHeader
                isHomeMode={isHomeMode}
                isOtherRoomsMode={isOtherRoomsMode}
                activeSpace={activeSpace}
                onOpenSummary={() => {
                    selectRequestIdRef.current += 1;
                    setActiveRoom(null);
                }}
            />

            <SidebarContent className="overflow-hidden">
                {activeSearchScope && (
                    <SearchField
                        value={activeSearchQuery}
                        onValueChange={(value) => {
                            setSearchQueries((queries) => ({
                                ...queries,
                                [activeSearchScope]: value,
                            }));
                        }}
                        label={isHomeMode
                            ? t("roomList.search.directMessages", { defaultValue: "Search direct messages" })
                            : t("roomList.search.otherRooms", { defaultValue: "Search other rooms" })}
                        clearLabel={t("roomList.search.clear", { defaultValue: "Clear room search" })}
                        clearButtonVariant="sidebar"
                        containerClassName="mx-2 mb-1 mt-2 shrink-0 group-data-[collapsible=icon]/sidebar:hidden"
                    />
                )}
                <RoomListBody
                    isHomeMode={isHomeMode}
                    rooms={filteredVisibleRooms}
                    activeRoomId={activeRoomId}
                    showRoomAvatars={showRoomAvatars.value}
                    directPartnersByRoomKey={directPartnersByRoomKey}
                    isSidebarCollapsed={isSidebarCollapsed}
                    statusMessage={displayedRoomListStatusMessage}
                    highlightQuery={appliedSearchQuery}
                    onInboxClick={isHomeMode ? handleOpenInbox : undefined}
                    isInboxActive={isInboxActive}
                    inboxMentionCount={inboxMentionCount}
                    onNewChatClick={isHomeMode ? onNewChatClick : undefined}
                    joinedVoiceRoomId={joinedVoiceRoomId}
                    joiningVoiceRoomId={joiningVoiceRoomId}
                    voiceParticipantsByRoomId={voiceParticipantsByRoomId}
                    ownUserId={myProfile?.user_id ?? null}
                    onSelect={handleSelectRoom}
                    enableRoomContextActions
                />
            </SidebarContent>

            {footer}

            <SidebarRail />
        </AppSidebar>
    );
}
