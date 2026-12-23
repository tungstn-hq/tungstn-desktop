import { RoomType, type RoomAccessPreview } from "@/core/types";
import { resolveNavigationScopeForRoom } from "@/lib/navigation-room-memory";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";

export async function focusJoinedRoomOrSpace(
  preview: RoomAccessPreview,
  joinedRoomId: string,
): Promise<void> {
  await Promise.all([
    useRoomStore.getState().fetchRooms(preview.client_id),
    useSpaceStore.getState().fetchSpaces(preview.client_id),
  ]);

  const roomState = useRoomStore.getState();
  const spaceState = useSpaceStore.getState();
  const joinedSpace = spaceState.spaces.find(
    (space) => space.client_id === preview.client_id && space.space_id === joinedRoomId,
  );

  if (preview.room_type === RoomType.Space || joinedSpace) {
    spaceState.setActiveSpace(joinedRoomId, [{
      clientId: preview.client_id,
      spaceId: joinedRoomId,
      displayName: joinedSpace?.display_name ?? preview.display_name ?? joinedRoomId,
    }]);
    roomState.setActiveRoom(null);
    return;
  }

  const scope = resolveNavigationScopeForRoom(
    preview.client_id,
    joinedRoomId,
    roomState.rooms,
    spaceState.spaces,
    spaceState.activeSpaceId,
    spaceState.activeMetaSpace,
    spaceState.roomFilters,
  );

  if (scope?.kind === "space") {
    spaceState.setActiveSpace(scope.spaceId);
  } else if (scope?.kind === "otherRooms" || (!scope && !preview.is_direct)) {
    spaceState.setActiveOtherRooms();
  } else {
    spaceState.setActiveSpace(null);
  }
  roomState.setActiveRoom(joinedRoomId);
}
