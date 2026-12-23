import { cancelTimelinePlacement, clearTimelineEventFocus, getTimelineEventFocus, readPosition, requestTimelineEventFocus } from "@/features/timeline";
import { CoreCommandError } from "@/core/bridge/common";
import { previewRoomByAddress } from "@/core/bridge/rooms";
import { roomListLoaded, useClientSyncStatusStore } from "@/stores/client-sync-status-store";
import { useEffect, useLayoutEffect, useRef } from "react";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { skipHistoryVisit, finishEventPlacement, useEventNavigation } from "./event-navigation";
import { resolveDestination } from "./model";
import { installNavigation, removeObsoleteHomeStorage, useNavigationStore } from "./navigation-store";

function handleUnavailable(revision: number): boolean {
  const navigation = useNavigationStore.getState();
  if (navigation.revision !== revision) return true;
  if (navigation.pending?.replay) { skipHistoryVisit(navigation.pending.replay); return true; }
  if (navigation.pending?.exactTarget === "event" && useEventNavigation.getState().request?.revision === revision) {
    useNavigationStore.setState({ pending: null });
    finishEventPlacement(revision, true);
    return true;
  }
  return false;
}

export function useNavigationRestoration(launchNotificationReady = true): void {
  const clientId = useClientStore((state) => state.activeClientId);
  const activeRoomId = useRoomStore((state) => state.activeRoomId);
  useLayoutEffect(() => () => {
    if (clientId && activeRoomId) clearTimelineEventFocus(clientId, activeRoomId);
  }, [clientId, activeRoomId]);
  useLayoutEffect(() => useNavigationStore.subscribe((navigation, previous) => {
    if (navigation.revision !== previous.revision && previous.clientId && previous.destination.kind === "room") {
      cancelTimelinePlacement(previous.clientId, previous.destination.roomId);
    }
  }), []);
  const rooms = useRoomStore((state) => state.rooms);
  const spaces = useSpaceStore((state) => state.spaces);
  const filters = useSpaceStore((state) => state.roomFilters);
  const spacesReady = useSpaceStore((state) => state.hasInitialized);
  const pending = useNavigationStore((state) => state.pending);
  const roomsLoading = useRoomStore((state) => state.isLoading);
  const roomError = useRoomStore((state) => state.error);
  const status = useClientSyncStatusStore((state) => clientId ? state.statuses[clientId] : undefined);
  const attempted = useRef<number | null>(null);
  const revision = useNavigationStore((state) => state.revision);
  const startup = usePreference<"previous" | "inbox">(preferenceKeys.startupView, "previous");

  useEffect(() => {
    if (!clientId || !pending || !roomListLoaded(status) || roomsLoading || roomError
      || status?.lifecycle === "Offline" || status?.lifecycle === "Error" || attempted.current === revision) return;
    if (pending.startup && (!launchNotificationReady || startup.isLoading || startup.value === "inbox")) return;
    const target = pending.destination;
    if (target.kind !== "room" && target.kind !== "space") return;
    if (resolveDestination(clientId, target, rooms, spaces, filters, !!pending.exactTarget) !== "pending") return;
    attempted.current = revision;
    void previewRoomByAddress(target.kind === "room" ? target.roomId : target.spaceId, clientId).then((preview) => {
      const navigation = useNavigationStore.getState();
      if (navigation.clientId !== clientId || navigation.revision !== revision || !navigation.pending) return;
      if (preview.membership === "Joined" || preview.membership === "Invited") {
        void useRoomStore.getState().fetchRooms(clientId);
        void useSpaceStore.getState().fetchSpaces(clientId);
        return;
      }
      if (handleUnavailable(revision)) return;
      installNavigation(() => {
        useSpaceStore.getState().setActiveSpace(null);
        useRoomStore.getState().setActiveRoom(null);
      });
      navigation.settle(revision, { kind: "inbox" });
      useNavigationStore.setState({ notice: "unavailable" });
    }).catch((error: unknown) => {
      if (useNavigationStore.getState().revision !== revision) return;
      if (error instanceof CoreCommandError && (error.httpStatusCode === 403 || error.httpStatusCode === 404) && handleUnavailable(revision)) return;
      useNavigationStore.setState({ notice: "waiting" });
    });
  }, [clientId, filters, launchNotificationReady, pending, revision, roomError, rooms, roomsLoading, spaces, startup.isLoading, startup.value, status]);

  useEffect(removeObsoleteHomeStorage, []);
  useEffect(() => {
    const navigation = useNavigationStore.getState();
    if (!clientId || navigation.clientId !== clientId || !pending || navigation.pending !== pending || navigation.revision !== revision) return;
    if (pending.startup && (!launchNotificationReady || startup.isLoading)) return;
    const requested = pending.startup && startup.value === "inbox"
      ? { kind: "inbox" as const } : pending.destination;
    if (requested.kind === "space" && !spacesReady) return;
    if (requested.kind === "room" && !spacesReady) {
      const room = rooms.find((entry) => entry.client_id === clientId && entry.room_id === requested.roomId);
      if (requested.context.spaceId || !room?.is_direct) return;
    }
    const resolved = resolveDestination(clientId, requested, rooms, spaces, filters, !!pending.exactTarget);
    if (resolved === "pending") {
      useNavigationStore.setState({ notice: "waiting" });
      return;
    }
    if (resolved === "unavailable" && handleUnavailable(revision)) return;
    if (pending.resolvedEventId && resolved !== "unavailable" && resolved.kind === "room"
      && rooms.some(room => room.client_id === clientId && room.room_id === resolved.roomId && room.membership !== "Joined")
      && handleUnavailable(revision)) return;
    const destination = resolved === "unavailable" ? { kind: "inbox" as const } : resolved;
    installNavigation(() => {
      const space = useSpaceStore.getState();
      if (destination.kind === "otherRooms" || (destination.kind === "room" && destination.context.otherRooms)) {
        space.setActiveOtherRooms();
      } else {
        space.setActiveSpace(destination.kind === "space" ? destination.spaceId
          : destination.kind === "room" ? destination.context.spaceId : null);
      }
      if (destination.kind === "room") {
        const position = pending.replay ? navigation.entries[navigation.cursor]?.position : readPosition(clientId, destination.roomId);
        if (pending.eventId) {
          requestTimelineEventFocus(clientId, destination.roomId, pending.eventId);
        } else if (pending.exactTarget !== "event" && position && !getTimelineEventFocus(clientId, destination.roomId)) {
          requestTimelineEventFocus(clientId, destination.roomId, position.eventId, position.viewportOffset, position.mode === "latest");
        }
      }
      useRoomStore.getState().setActiveRoom(destination.kind === "room" ? destination.roomId : null);
    });
    navigation.settle(revision, destination);
    if (resolved === "unavailable") useNavigationStore.setState({ notice: "unavailable" });
  }, [clientId, filters, launchNotificationReady, pending, revision, rooms, spaces, spacesReady, startup.isLoading, startup.value]);
}

export function openConversation(clientId: string, roomId: string, eventId?: string, exactTarget?: "room"): void {
  if (useClientStore.getState().activeClientId !== clientId) return;
  const space = useSpaceStore.getState();
  useNavigationStore.getState().request({ kind: "room", roomId,
    context: { spaceId: space.activeSpaceId, otherRooms: space.activeMetaSpace === "otherRooms" },
  }, eventId, exactTarget);
}
