import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ScrollArea } from "@/components/ui/scroll-area";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { useNotificationStore } from "@/stores/notification-store";
import { InvitePeopleDialog } from "@/features/invites";
import { RoomType, type RoomSummary, type SpaceSummary } from "@/core/types";
import { buildRoomUpgradeIndex, resolveSpaceFilterRoomIds } from "@/lib/room-upgrades";
import { colorForSpaceEntityId, computeSpaceUnreadCount } from "../model/space-page";
import { SpaceContentsSurface } from "../contents/components/space-contents-surface";
import { SpaceJoinPreviewDialog } from "../contents/components/space-join-preview-dialog";
import { useSpaceContents } from "../contents/controller/use-space-contents";
import { useSpaceRailHierarchy } from "../contents/controller/use-space-rail-hierarchy";
import { buildLocalJoinedSpaceRows } from "../contents/model/local-space-fallback";
import {
    buildSpaceUpgradeLookup,
    filterSupersededSpaceItems,
    type OutdatedSpaceChild,
} from "../contents/model/space-room-upgrades";
import type { VisibleSpaceRoomRow } from "../contents/model/visible-space-rows";
import { AddSpaceChildrenDialog } from "../management/add-space-children-dialog";
import { updateOutdatedSpaceChildLinks } from "../management/update-space-child-links";
import { SpacePageActions } from "./space-page/space-page-actions";
import {
    useSpaceInviteActions,
    useSpacePermissions,
} from "./space-page/space-page-hooks";
import {
    SPACE_PAGE_CONTAINER_CLASS,
    SpaceHero,
    SpaceInvitePanel,
    SpacePageBackground,
    type SpacePageMetrics,
    SpaceStickyHeader,
    SpaceUpgradeNotices,
} from "./space-page/space-page-shell";

interface SpacePageProps {
    onAddToSpaceClick: () => void;
    onOpenSettings?: () => void;
}

export function SpacePage({ onAddToSpaceClick, onOpenSettings }: SpacePageProps) {
    const { t } = useTranslation();
    const spaces = useSpaceStore((state) => state.spaces);
    const roomFilters = useSpaceStore((state) => state.roomFilters);
    const activeSpaceId = useSpaceStore((state) => state.activeSpaceId);
    const setActiveSpace = useSpaceStore((state) => state.setActiveSpace);
    const activeSpacePath = useSpaceStore((state) => state.activeSpacePath);
    const fetchSpaces = useSpaceStore((state) => state.fetchSpaces);
    const fetchRooms = useRoomStore((state) => state.fetchRooms);
    const rooms = useRoomStore((state) => state.rooms);
    const setActiveRoom = useRoomStore((state) => state.setActiveRoom);
    const roomUnread = useNotificationStore((state) => state.roomUnread);

    const [heroVisible, setHeroVisible] = useState(true);
    const [inviteDialogOpen, setInviteDialogOpen] = useState(false);
    const [addChildrenOpen, setAddChildrenOpen] = useState(false);
    const [previewRow, setPreviewRow] = useState<VisibleSpaceRoomRow | null>(null);
    const previewReturnFocusRef = useRef<{
        element: HTMLDivElement | null;
        rowKey: string;
    } | null>(null);
    const heroRef = useRef<HTMLDivElement>(null);
    const scrollRootRef = useRef<HTMLDivElement>(null);
    const roomCountLabel = (count: number) => count === 1
        ? t("spaces.counts.room.one", { count, defaultValue: "{{count}} room" })
        : t("spaces.counts.room.other", { count, defaultValue: "{{count}} rooms" });
    const spaceCountLabel = (count: number) => count === 1
        ? t("spaces.counts.space.one", { count, defaultValue: "{{count}} space" })
        : t("spaces.counts.space.other", { count, defaultValue: "{{count}} spaces" });
    const memberCountLabel = (count: number) =>
        t("spaces.counts.member", {
            count,
            defaultValue_one: "{{count}} member",
            defaultValue_other: "{{count}} members",
        });
    const unreadCountLabel = (count: number) =>
        t("spaces.counts.unread", { count, defaultValue: "{{count}} unread" });
    const activeSpace = useMemo(
        () => spaces.find((space) => space.space_id === activeSpaceId) ?? null,
        [spaces, activeSpaceId],
    );
    const isInvitedSpace = activeSpace?.membership === "Invited";
    const successorSpace = useMemo(
        () => activeSpace?.upgrade.successor_room_id
            ? (spaces.find((space) => space.client_id === activeSpace.client_id && space.space_id === activeSpace.upgrade.successor_room_id) ?? null)
            : null,
        [activeSpace, spaces],
    );
    const predecessorSpace = useMemo(
        () => activeSpace?.upgrade.predecessor_room_id
            ? (spaces.find((space) => space.client_id === activeSpace.client_id && space.space_id === activeSpace.upgrade.predecessor_room_id) ?? null)
            : null,
        [activeSpace, spaces],
    );
    const roomUpgradeIndex = useMemo(() => buildRoomUpgradeIndex(rooms), [rooms]);
    const activeClientId = activeSpace?.client_id ?? null;
    const upgradeLookup = useMemo(
        () =>
            activeClientId
                ? buildSpaceUpgradeLookup(activeClientId, rooms, spaces)
                : null,
        [activeClientId, rooms, spaces],
    );
    const joinedSpacesById = useMemo<ReadonlyMap<string, SpaceSummary>>(() => {
        const map = new Map<string, SpaceSummary>();
        if (!activeClientId) return map;
        for (const space of spaces) {
            if (space.client_id === activeClientId && space.membership === "Joined") {
                map.set(space.space_id, space);
            }
        }
        return map;
    }, [activeClientId, spaces]);
    const joinedRoomsById = useMemo<ReadonlyMap<string, RoomSummary>>(() => {
        const map = new Map<string, RoomSummary>();
        if (!activeClientId) return map;
        for (const room of rooms) {
            if (room.client_id === activeClientId && room.membership === "Joined") {
                map.set(room.room_id, room);
            }
        }
        return map;
    }, [activeClientId, rooms]);
    const joinedRoomIds = useMemo<ReadonlySet<string>>(() => {
        const ids = new Set<string>();
        for (const spaceId of joinedSpacesById.keys()) ids.add(spaceId);
        for (const roomId of joinedRoomsById.keys()) ids.add(roomId);
        return ids;
    }, [joinedRoomsById, joinedSpacesById]);

    const { controller, snapshot: contentsSnapshot } = useSpaceContents(
        isInvitedSpace ? null : (activeSpace?.client_id ?? null),
        isInvitedSpace ? null : (activeSpace?.space_id ?? null),
    );
    const railSnapshot = useSpaceRailHierarchy(
        isInvitedSpace ? null : (activeSpace?.client_id ?? null),
    );
    const railGroups = railSnapshot?.groups;
    const fallbackJoinedRows = useMemo(
        () =>
            !activeSpace || isInvitedSpace
                ? []
                : buildLocalJoinedSpaceRows({
                    clientId: activeSpace.client_id,
                    spaceId: activeSpace.space_id,
                    rooms,
                    spaces,
                    roomFilters,
                    railGroups,
                    roomUpgradeIndex,
                }),
        [activeSpace, isInvitedSpace, railGroups, roomFilters, roomUpgradeIndex, rooms, spaces],
    );
    const {
        handleSpaceInviteAction,
        spaceInviteAction,
        spaceInviteError,
    } = useSpaceInviteActions({
        activeSpace,
        fetchRooms,
        fetchSpaces,
        setActiveRoom,
        setActiveSpace,
    });
    const spacePermissions = useSpacePermissions(activeSpace, isInvitedSpace);

    const rootContentRows = useMemo(
        () =>
            contentsSnapshot?.items.filter(
                (item): item is VisibleSpaceRoomRow =>
                    item.kind === "room" && item.level === 1,
            ) ?? [],
        [contentsSnapshot?.items],
    );
    const visibleRootContentRows = useMemo(
        () =>
            filterSupersededSpaceItems(rootContentRows, upgradeLookup).filter(
                (item): item is VisibleSpaceRoomRow => item.kind === "room",
            ),
        [rootContentRows, upgradeLookup],
    );
    const displayedRoomCount = visibleRootContentRows.filter(
        (item) => item.room.room_type !== RoomType.Space,
    ).length;
    const displayedSpaceCount = visibleRootContentRows.filter(
        (item) => item.room.room_type === RoomType.Space,
    ).length;

    useEffect(() => {
        const scrollRoot = scrollRootRef.current;
        const hero = heroRef.current;
        if (!scrollRoot || !hero || typeof IntersectionObserver === "undefined") {
            return;
        }

        const observer = new IntersectionObserver(
            ([entry]) => setHeroVisible(entry?.isIntersecting ?? true),
            { root: scrollRoot },
        );
        observer.observe(hero);
        return () => observer.disconnect();
    }, [activeSpaceId]);

    if (!activeSpace) {
        return null;
    }

    const heroColor = colorForSpaceEntityId(activeSpace.space_id);
    const spaceRoomIds = new Set(resolveSpaceFilterRoomIds(
        roomFilters,
        activeSpace.client_id,
        activeSpace.space_id,
        roomUpgradeIndex,
    ));
    const spaceUnreadCount = computeSpaceUnreadCount(
        rooms,
        activeSpace.client_id,
        spaceRoomIds,
        roomUnread,
    );
    const canInvite = spacePermissions?.can_invite ?? false;
    const canEditChildren = spacePermissions?.can_edit_children ?? false;
    const memberCount = contentsSnapshot?.root?.num_joined_members ?? 0;
    const countsReady =
        !isInvitedSpace
        && contentsSnapshot !== null
        && contentsSnapshot.root !== null
        && !(contentsSnapshot.rootLoading && rootContentRows.length === 0)
        && !(contentsSnapshot.rootError && rootContentRows.length === 0);
    const metrics: SpacePageMetrics = {
        displayedRoomCount,
        displayedSpaceCount,
        memberCount,
        spaceUnreadCount,
        countsReady,
        roomCountLabel,
        spaceCountLabel,
        memberCountLabel,
        unreadCountLabel,
    };

    const openSpaceById = (spaceId: string) => {
        setActiveRoom(null);
        setActiveSpace(spaceId);
    };
    const navigationPath =
        activeSpacePath.at(-1)?.spaceId === activeSpace.space_id
            ? activeSpacePath
            : [{
                clientId: activeSpace.client_id,
                spaceId: activeSpace.space_id,
                displayName: activeSpace.display_name,
            }];
    const openSubspace = (row: VisibleSpaceRoomRow) => {
        setActiveRoom(null);
        setActiveSpace(row.room.room_id, [
            ...navigationPath,
            {
                clientId: activeSpace.client_id,
                spaceId: row.room.room_id,
                displayName: row.room.display_name,
            },
        ]);
    };
    const handleJoinedContent = (
        row: VisibleSpaceRoomRow,
        joinedRoomId: string,
    ) => {
        previewReturnFocusRef.current = null;
        void controller?.reset(row.parentSpaceId);
        if (row.room.room_type === RoomType.Space) {
            setActiveRoom(null);
            setActiveSpace(joinedRoomId, [
                ...navigationPath,
                {
                    clientId: activeSpace.client_id,
                    spaceId: joinedRoomId,
                    displayName: row.room.display_name,
                },
            ]);
        } else {
            setActiveRoom(joinedRoomId);
        }
    };
    const openAddChildren = canEditChildren
        ? () => setAddChildrenOpen(true)
        : null;
    const handleUpdateOutdatedLinks = canEditChildren
        ? async (targets: readonly OutdatedSpaceChild[]) => {
            const result = await updateOutdatedSpaceChildLinks(
                activeSpace.client_id,
                activeSpace.space_id,
                targets,
            );
            if (result.successfulIds.length > 0) {
                await controller?.reset(activeSpace.space_id);
            }
            return result.failures;
        }
        : undefined;
    const stickyActions = isInvitedSpace ? null : (
        <SpacePageActions
            mode="sticky"
            canInvite={canInvite}
            onInviteClick={() => setInviteDialogOpen(true)}
            onOpenSettings={onOpenSettings}
            onAddToSpaceClick={openAddChildren}
        />
    );
    const heroActions = isInvitedSpace ? null : (
        <SpacePageActions
            mode="hero"
            canInvite={canInvite}
            onInviteClick={() => setInviteDialogOpen(true)}
            onOpenSettings={onOpenSettings}
            onAddToSpaceClick={openAddChildren}
        />
    );

    return (
        <TooltipProvider>
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
                <SpacePageBackground clientId={activeSpace.client_id} bannerUrl={activeSpace.banner_url} heroColor={heroColor} />
                <SpaceStickyHeader
                    space={activeSpace}
                    heroColor={heroColor}
                    heroVisible={heroVisible}
                    metrics={metrics}
                    actions={stickyActions}
                />

                <ScrollArea ref={scrollRootRef} className="flex-1">
                    <div className={`${SPACE_PAGE_CONTAINER_CLASS} space-y-5 py-5`}>
                        <SpaceHero
                            space={activeSpace}
                            heroRef={heroRef}
                            heroColor={heroColor}
                            metrics={metrics}
                            actions={heroActions}
                        />

                        {isInvitedSpace && (
                            <SpaceInvitePanel
                                space={activeSpace}
                                action={spaceInviteAction}
                                error={spaceInviteError}
                                onAccept={() => { void handleSpaceInviteAction("accept"); }}
                                onDecline={() => { void handleSpaceInviteAction("decline"); }}
                            />
                        )}
                        {!isInvitedSpace && (
                            <>
                                <SpaceUpgradeNotices
                                    space={activeSpace}
                                    successorSpace={successorSpace}
                                    predecessorSpace={predecessorSpace}
                                    onOpenSpace={openSpaceById}
                                />

                                {controller && contentsSnapshot ? (
                                    <SpaceContentsSurface
                                        key={`${activeSpace.client_id}:${activeSpace.space_id}`}
                                        canEditChildren={canEditChildren}
                                        clientId={activeSpace.client_id}
                                        controller={controller}
                                        fallbackJoinedRows={fallbackJoinedRows}
                                        joinedRoomIds={joinedRoomIds}
                                        joinedRoomsById={joinedRoomsById}
                                        joinedSpacesById={joinedSpacesById}
                                        navigationPath={navigationPath}
                                        scrollContainerRef={scrollRootRef}
                                        snapshot={contentsSnapshot}
                                        upgradeLookup={upgradeLookup}
                                        onAdd={openAddChildren}
                                        onNavigateBreadcrumb={(index) => {
                                            const destination = navigationPath[index];
                                            if (!destination) return;
                                            setActiveRoom(null);
                                            setActiveSpace(
                                                destination.spaceId,
                                                navigationPath.slice(0, index + 1),
                                            );
                                        }}
                                        onOpenPreview={(row, returnFocusElement) => {
                                            previewReturnFocusRef.current = {
                                                element: returnFocusElement,
                                                rowKey: row.key,
                                            };
                                            setPreviewRow(row);
                                        }}
                                        onOpenRoom={setActiveRoom}
                                        onOpenSpace={openSubspace}
                                        onUpdateOutdatedLinks={handleUpdateOutdatedLinks}
                                    />
                                ) : null}
                            </>
                        )}
                    </div>
                </ScrollArea>
                <InvitePeopleDialog
                    open={inviteDialogOpen}
                    onOpenChange={setInviteDialogOpen}
                    clientId={activeSpace.client_id}
                    roomId={activeSpace.space_id}
                    targetLabel={activeSpace.display_name}
                    variant="space"
                />
                <SpaceJoinPreviewDialog
                    clientId={activeSpace.client_id}
                    joinedRoomIds={joinedRoomIds}
                    open={previewRow !== null}
                    row={previewRow}
                    onCloseAutoFocus={(event) => {
                        const returnFocus = previewReturnFocusRef.current;
                        previewReturnFocusRef.current = null;
                        if (!returnFocus?.element?.isConnected) return;
                        event.preventDefault();
                        controller?.setFocusedRow(returnFocus.rowKey);
                        returnFocus.element.focus();
                    }}
                    onOpenChange={(open) => {
                        if (!open) setPreviewRow(null);
                    }}
                    onJoined={handleJoinedContent}
                    onKnocked={(row) => {
                        void controller?.reset(row.parentSpaceId);
                    }}
                />
                <AddSpaceChildrenDialog
                    directChildIds={rootContentRows.map((row) => row.room.room_id)}
                    open={addChildrenOpen}
                    parentSpace={activeSpace}
                    onOpenChange={setAddChildrenOpen}
                    onCreateOrJoin={onAddToSpaceClick}
                    onChildrenChanged={async () => {
                        await controller?.reset(activeSpace.space_id);
                    }}
                />
            </div>
        </TooltipProvider>
    );
}
