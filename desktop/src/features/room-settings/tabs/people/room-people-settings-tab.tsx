import type { RoomSettingsContext } from "../../context/room-settings-context";
import { KnockRequestsPanel } from "../../components/room-settings/knock-requests-panel";

export function RoomPeopleSettingsTab({
  isLoadingKnockRequests,
  knockRequests,
  knockRequestsError,
  reloadKnockRequests,
  reloadRoom,
  room,
}: RoomSettingsContext) {
  return (
    <KnockRequestsPanel
      clientId={room.client_id}
      roomId={room.room_id}
      knockRequests={knockRequests}
      knockRequestsError={knockRequestsError}
      isLoadingKnockRequests={isLoadingKnockRequests}
      onReloadKnockRequests={reloadKnockRequests}
      onAccepted={reloadRoom}
      showHeading={false}
    />
  );
}
