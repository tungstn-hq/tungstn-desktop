import { RoomPeopleProvider } from "../context/room-people-context";
import { useTranslation } from "react-i18next";
import type { RoomSummary } from "@/core/types";
import { SettingsSurface } from "@/shared/settings-shell";
import { useRoomSettingsContext } from "../context/use-room-settings-context";
import { roomSettingsTabs } from "../registry";

interface RoomSettingsPageProps {
  room: RoomSummary;
  onClose: () => void;
  onOpenGlobalNotificationSettings?: () => void;
}

export function RoomSettingsPage({
  room,
  onClose,
  onOpenGlobalNotificationSettings,
}: RoomSettingsPageProps) {
  const { t } = useTranslation();
  const context = useRoomSettingsContext(
    room,
    onClose,
    onOpenGlobalNotificationSettings,
  );

  return (
    <RoomPeopleProvider
      clientId={room.client_id}
      roomId={room.room_id}
      kind="room"
      name={room.display_name}
      roomType={room.room_type}
      isDirect={room.is_direct && room.member_count === 2}
      onPermissionsChanged={async () => {
        await Promise.all([
          context.reloadPermissions(),
          context.reloadKnockRequests(),
        ]);
      }}
    >
      <SettingsSurface
        categoryLabel={room.display_name}
        context={context}
        defaultTabId="general"
        onBack={onClose}
        tabs={roomSettingsTabs}
        title={t("roomSettings.title", { defaultValue: "Room Settings" })}
      />
    </RoomPeopleProvider>
  );
}
