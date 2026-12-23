import * as roomBridge from "@/core/bridge/rooms";
import {
  RoomType,
  type RoomAccessPreview,
  type RoomSummary,
  type SpaceSummary,
} from "@/core/types";
import { resolveNavigationScopeForRoom } from "@/lib/navigation-room-memory";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";

export const JOIN_STORE_SYNC_WAIT_TIMEOUT_MS = 12_000;

export type HydratedJoinedTarget =
  | {
    kind: "space";
    clientId: string;
    spaceId: string;
    displayName: string;
    avatarUrl: string | null;
  }
  | {
    kind: "room";
    clientId: string;
    roomId: string;
    displayName: string;
    avatarUrl: string | null;
    isDirect: boolean;
    roomType: RoomType;
  };

export type HydrateJoinedTargetResult =
  | HydratedJoinedTarget
  | { kind: "cancelled" }
  | { kind: "timeout" };

export interface HydrateJoinedTargetParams {
  clientId: string;
  joinedRoomId: string;
  preview?: RoomAccessPreview | null;
  signal?: AbortSignal;
  onWaitingForSync?: (roomId: string) => void;
  waitTimeoutMs?: number;
}

function findJoinedSpaceInStore(
  spaces: readonly SpaceSummary[],
  clientId: string,
  spaceId: string,
): SpaceSummary | undefined {
  return spaces.find(
    (space) => space.client_id === clientId && space.space_id === spaceId,
  );
}

function findJoinedRoomInStore(
  rooms: readonly RoomSummary[],
  clientId: string,
  roomId: string,
): RoomSummary | undefined {
  return rooms.find(
    (room) =>
      room.client_id === clientId
      && room.room_id === roomId
      && room.membership === "Joined",
  );
}

function isActiveAccount(clientId: string): boolean {
  return useClientStore.getState().activeClientId === clientId;
}

function buildFallbackJoinedTarget(
  clientId: string,
  joinedRoomId: string,
  preview?: RoomAccessPreview | null,
  summary?: RoomSummary | null,
): HydratedJoinedTarget {
  const roomType = summary?.room_type ?? preview?.room_type ?? RoomType.Default;
  const displayName = summary?.display_name || preview?.display_name || joinedRoomId;
  const avatarUrl = summary?.avatar_url ?? preview?.avatar_url ?? null;

  if (roomType === RoomType.Space) {
    return {
      kind: "space",
      clientId,
      spaceId: joinedRoomId,
      displayName,
      avatarUrl,
    };
  }

  return {
    kind: "room",
    clientId,
    roomId: joinedRoomId,
    displayName,
    avatarUrl,
    isDirect: summary?.is_direct ?? preview?.is_direct ?? false,
    roomType,
  };
}

export function findHydratedTargetInStores(
  clientId: string,
  joinedRoomId: string,
  preview?: RoomAccessPreview | null,
): HydratedJoinedTarget | null {
  if (!isActiveAccount(clientId)) return null;

  const space = findJoinedSpaceInStore(useSpaceStore.getState().spaces, clientId, joinedRoomId);
  if (space) {
    return {
      kind: "space",
      clientId,
      spaceId: joinedRoomId,
      displayName: space.display_name || preview?.display_name || joinedRoomId,
      avatarUrl: space.avatar_url ?? preview?.avatar_url ?? null,
    };
  }

  const room = findJoinedRoomInStore(useRoomStore.getState().rooms, clientId, joinedRoomId);
  if (room) {
    return {
      kind: "room",
      clientId,
      roomId: joinedRoomId,
      displayName: room.display_name || preview?.display_name || joinedRoomId,
      avatarUrl: room.avatar_url ?? preview?.avatar_url ?? null,
      isDirect: room.is_direct,
      roomType: room.room_type,
    };
  }

  return null;
}

async function fetchTargetedEntry(
  clientId: string,
  joinedRoomId: string,
  preview?: RoomAccessPreview | null,
  signal?: AbortSignal,
): Promise<HydratedJoinedTarget | { kind: "cancelled" } | null> {
  if (signal?.aborted) return { kind: "cancelled" };

  // Never mutate active workspace stores when the user switched to another account.
  if (!isActiveAccount(clientId)) {
    const summary = await Promise.resolve(roomBridge.getRoom(clientId, joinedRoomId)).catch(() => null);
    if (signal?.aborted) return { kind: "cancelled" };
    return buildFallbackJoinedTarget(clientId, joinedRoomId, preview, summary);
  }

  if (preview?.room_type === RoomType.Space) {
    await useSpaceStore.getState().fetchSpaces(clientId);
    if (signal?.aborted) return { kind: "cancelled" };
    if (!isActiveAccount(clientId)) {
      return buildFallbackJoinedTarget(clientId, joinedRoomId, preview);
    }
    return findHydratedTargetInStores(clientId, joinedRoomId, preview);
  }

  const summary = await Promise.resolve(roomBridge.getRoom(clientId, joinedRoomId)).catch(() => null);
  if (signal?.aborted) return { kind: "cancelled" };
  if (!isActiveAccount(clientId)) {
    return buildFallbackJoinedTarget(clientId, joinedRoomId, preview, summary);
  }

  if (summary) {
    if (summary.room_type === RoomType.Space) {
      await useSpaceStore.getState().fetchSpaces(clientId);
      if (signal?.aborted) return { kind: "cancelled" };
      if (!isActiveAccount(clientId)) {
        return buildFallbackJoinedTarget(clientId, joinedRoomId, preview, summary);
      }
      return findHydratedTargetInStores(clientId, joinedRoomId, preview);
    }

    if (summary.membership === "Joined") {
      useRoomStore.getState().upsertRoom(summary);
      return {
        kind: "room",
        clientId,
        roomId: joinedRoomId,
        displayName: summary.display_name || preview?.display_name || joinedRoomId,
        avatarUrl: summary.avatar_url ?? preview?.avatar_url ?? null,
        isDirect: summary.is_direct,
        roomType: summary.room_type,
      };
    }
  }

  await useSpaceStore.getState().fetchSpaces(clientId);
  if (signal?.aborted) return { kind: "cancelled" };
  if (!isActiveAccount(clientId)) {
    return buildFallbackJoinedTarget(clientId, joinedRoomId, preview, summary);
  }
  return findHydratedTargetInStores(clientId, joinedRoomId, preview);
}

function waitForEntryInStores(
  clientId: string,
  joinedRoomId: string,
  preview: RoomAccessPreview | null | undefined,
  waitTimeoutMs: number,
  signal?: AbortSignal,
): Promise<HydrateJoinedTargetResult> {
  if (!isActiveAccount(clientId)) {
    return Promise.resolve(buildFallbackJoinedTarget(clientId, joinedRoomId, preview));
  }
  const existing = findHydratedTargetInStores(clientId, joinedRoomId, preview);
  if (existing) return Promise.resolve(existing);
  if (signal?.aborted) return Promise.resolve({ kind: "cancelled" });

  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubRooms = () => {};
    let unsubSpaces = () => {};
    let unsubClients = () => {};

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      unsubRooms();
      unsubSpaces();
      unsubClients();
      signal?.removeEventListener("abort", handleAbort);
    };

    const finish = (result: HydrateJoinedTargetResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const checkStores = () => {
      if (!isActiveAccount(clientId)) {
        finish(buildFallbackJoinedTarget(clientId, joinedRoomId, preview));
        return;
      }
      const target = findHydratedTargetInStores(clientId, joinedRoomId, preview);
      if (target) finish(target);
    };

    const handleAbort = () => finish({ kind: "cancelled" });

    unsubRooms = useRoomStore.subscribe(checkStores);
    unsubSpaces = useSpaceStore.subscribe(checkStores);
    unsubClients = useClientStore.subscribe(checkStores);
    signal?.addEventListener("abort", handleAbort, { once: true });

    timer = setTimeout(() => {
      finish({ kind: "timeout" });
    }, waitTimeoutMs);

    checkStores();
  });
}

/**
 * Hydrate a newly joined room or space with minimal network work and zero
 * premature navigation into "Room not found" or blank spaces.
 */
export async function hydrateJoinedTarget({
  clientId,
  joinedRoomId,
  preview = null,
  signal,
  onWaitingForSync,
  waitTimeoutMs = JOIN_STORE_SYNC_WAIT_TIMEOUT_MS,
}: HydrateJoinedTargetParams): Promise<HydrateJoinedTargetResult> {
  if (signal?.aborted) return { kind: "cancelled" };

  const inStore = findHydratedTargetInStores(clientId, joinedRoomId, preview);
  if (inStore) return inStore;

  const fetched = await fetchTargetedEntry(clientId, joinedRoomId, preview, signal);
  if (fetched) return fetched;

  onWaitingForSync?.(joinedRoomId);
  const waited = await waitForEntryInStores(
    clientId,
    joinedRoomId,
    preview,
    waitTimeoutMs,
    signal,
  );
  if (waited.kind !== "timeout") return waited;

  const finalCheck = await fetchTargetedEntry(clientId, joinedRoomId, preview, signal);
  if (finalCheck) return finalCheck;

  return { kind: "timeout" };
}

export function focusHydratedTarget(target: HydratedJoinedTarget): void {
  const roomState = useRoomStore.getState();
  const spaceState = useSpaceStore.getState();

  if (target.kind === "space") {
    spaceState.setActiveSpace(target.spaceId, [{
      clientId: target.clientId,
      spaceId: target.spaceId,
      displayName: target.displayName,
    }]);
    roomState.setActiveRoom(null);
    return;
  }

  const scope = resolveNavigationScopeForRoom(
    target.clientId,
    target.roomId,
    roomState.rooms,
    spaceState.spaces,
    spaceState.activeSpaceId,
    spaceState.activeMetaSpace,
    spaceState.roomFilters,
  );

  if (scope?.kind === "space") {
    spaceState.setActiveSpace(scope.spaceId);
  } else if (scope?.kind === "otherRooms" || (!scope && !target.isDirect)) {
    spaceState.setActiveOtherRooms();
  } else {
    spaceState.setActiveSpace(null);
  }
  roomState.setActiveRoom(target.roomId);
}

/**
 * Focus a room or space that is already joined locally with zero network calls.
 */
export function focusLocalRoomOrSpace(
  clientId: string,
  preview: Pick<RoomAccessPreview, "room_id" | "display_name" | "avatar_url" | "room_type" | "is_direct">,
): void {
  const existing = findHydratedTargetInStores(clientId, preview.room_id);
  if (existing) {
    focusHydratedTarget(existing);
    return;
  }

  if (preview.room_type === RoomType.Space) {
    focusHydratedTarget({
      kind: "space",
      clientId,
      spaceId: preview.room_id,
      displayName: preview.display_name?.trim() || preview.room_id,
      avatarUrl: preview.avatar_url,
    });
    return;
  }

  focusHydratedTarget({
    kind: "room",
    clientId,
    roomId: preview.room_id,
    displayName: preview.display_name?.trim() || preview.room_id,
    avatarUrl: preview.avatar_url,
    isDirect: preview.is_direct,
    roomType: preview.room_type,
  });
}

export async function focusJoinedRoomOrSpace(
  preview: RoomAccessPreview,
  joinedRoomId: string,
  options?: { signal?: AbortSignal; waitTimeoutMs?: number },
): Promise<boolean> {
  const hydrated = await hydrateJoinedTarget({
    clientId: preview.client_id,
    joinedRoomId,
    preview,
    signal: options?.signal,
    waitTimeoutMs: options?.waitTimeoutMs,
  });

  if (hydrated.kind === "cancelled" || hydrated.kind === "timeout") {
    return false;
  }

  focusHydratedTarget(hydrated);
  return true;
}
