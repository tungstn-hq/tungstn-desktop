import { RoomEmoticonsSettings } from "@/features/timeline";
import type { RoomSettingsContext } from "../../context/room-settings-context";

export function RoomEmoticonsSettingsTab({ room }: RoomSettingsContext) {
  return <RoomEmoticonsSettings room={room} />;
}

