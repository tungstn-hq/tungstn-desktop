import type { RoomSettingsContext } from "../../context/room-settings-context";
import { RoomGeneralSettings } from "../../components/room-settings/room-general-settings";

export function RoomGeneralSettingsTab({
  close,
  permissions,
  reloadPermissions,
  room,
}: RoomSettingsContext) {
  return (
    <RoomGeneralSettings
      room={room}
      permissions={permissions}
      onClose={close}
      onReloadPermissions={reloadPermissions}
    />
  );
}
