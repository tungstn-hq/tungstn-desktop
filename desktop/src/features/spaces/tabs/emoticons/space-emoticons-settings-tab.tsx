import { RoomEmoticonsSettings } from "@/features/room-settings";
import type { SpaceSettingsContext } from "../../context/space-settings-context";

export function SpaceEmoticonsSettingsTab({ space }: SpaceSettingsContext) {
  return (
    <RoomEmoticonsSettings
      room={{ client_id: space.client_id, room_id: space.space_id }}
      scope="space"
    />
  );
}
