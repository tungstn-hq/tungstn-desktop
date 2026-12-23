import { useTranslation } from "react-i18next";
import { commandIds } from "@/core/commands/ids";
import { useCommandHandler } from "@/core/commands/use-command";
import { RoomSettingsPage } from "@/features/room-settings";
import { SettingsPage } from "@/features/settings";
import {
  activeSettingsOverlayRoute,
  useShellStore,
} from "@/features/shell/state/shell-store";
import { SpaceSettingsPage } from "@/features/spaces";
import { SettingsOverlayFrame } from "@/shared/settings-shell";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";

export function SettingsOverlays() {
  const { t } = useTranslation();
  const route = useShellStore(activeSettingsOverlayRoute);
  const closing = useShellStore((state) => state.settingsOverlayClosing);
  const openSettings = useShellStore((state) => state.openSettings);
  const toggleCommandPalette = useShellStore((state) => state.toggleCommandPalette);
  const rooms = useRoomStore((state) => state.rooms);
  const spaces = useSpaceStore((state) => state.spaces);
  const close = useCommandHandler(commandIds.dialogClose);

  if (!route) return null;

  if (route.kind === "room") {
    const room = rooms.find(
      (entry) =>
        entry.client_id === route.clientId
        && entry.room_id === route.roomId,
    );
    if (!room) return null;

    return (
      <SettingsOverlayFrame
        closing={closing}
        label={t("roomSettings.title", { defaultValue: "Room Settings" })}
      >
        <RoomSettingsPage
          key={JSON.stringify([room.client_id, room.room_id])}
          room={room}
          onClose={close}
          onOpenGlobalNotificationSettings={() => openSettings("notifications")}
        />
      </SettingsOverlayFrame>
    );
  }

  if (route.kind === "space") {
    const space = spaces.find(
      (entry) =>
        entry.client_id === route.clientId
        && entry.space_id === route.spaceId,
    );
    if (!space) return null;

    return (
      <SettingsOverlayFrame
        closing={closing}
        label={t("spaceSettings.title", { defaultValue: "Space Settings" })}
      >
        <SpaceSettingsPage
          key={JSON.stringify([space.client_id, space.space_id])}
          space={space}
          onClose={close}
        />
      </SettingsOverlayFrame>
    );
  }

  return (
    <SettingsOverlayFrame
      closing={closing}
      label={t("settings.layout.title", { defaultValue: "Settings" })}
    >
      <SettingsPage
        initialSectionId={route.initialSectionId}
        initialTargetId={route.initialTargetId}
        onClose={close}
        onSearch={toggleCommandPalette}
      />
    </SettingsOverlayFrame>
  );
}
