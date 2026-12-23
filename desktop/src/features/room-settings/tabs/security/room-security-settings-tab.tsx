import type { RoomSettingsContext } from "../../context/room-settings-context";
import { RoomSecuritySettings } from "../../components/room-settings/room-security-settings";

export function RoomSecuritySettingsTab({
  capabilities,
  permissions,
  reloadRoom,
  room,
}: RoomSettingsContext) {
  return (
    <RoomSecuritySettings
      room={room}
      permissions={permissions}
      onReloadRoom={reloadRoom}
      roomVersionsCapability={capabilities.roomVersions}
    />
  );
}
