import type { RoomSettingsContext } from "../context/room-settings-context";

export type RoomUpgradeDisabledReason =
  | "already-replaced"
  | "already-default"
  | "capability-loading"
  | "permissions-loading"
  | "permission-denied";

export function hasRoomUpgradeRelation({ room }: RoomSettingsContext): boolean {
  return Boolean(
    room.upgrade.predecessor_room_id || room.upgrade.successor_room_id,
  );
}

export function recommendedRoomUpgradeVersion({
  capabilities,
  room,
}: RoomSettingsContext): string | null {
  const defaultVersion = capabilities.roomVersions?.default_version ?? null;
  if (!defaultVersion || defaultVersion === room.room_version) return null;
  return defaultVersion;
}

export function canUpgradeRoom(context: RoomSettingsContext): boolean {
  return Boolean(
    context.permissions?.can_upgrade_room
      && recommendedRoomUpgradeVersion(context)
      && !context.room.upgrade.successor_room_id,
  );
}

export function roomUpgradeDisabledReason(
  context: RoomSettingsContext,
): RoomUpgradeDisabledReason | null {
  if (context.room.upgrade.successor_room_id) {
    return "already-replaced";
  }
  if (!context.capabilities.roomVersions) {
    return "capability-loading";
  }
  if (!recommendedRoomUpgradeVersion(context)) {
    return "already-default";
  }
  if (!context.permissions) {
    return "permissions-loading";
  }
  if (!context.permissions.can_upgrade_room) {
    return "permission-denied";
  }
  return null;
}

export function isRoomAdvancedSettingsVisible(
  context: RoomSettingsContext,
): boolean {
  return Boolean(
    context.preferences.developerMode
      || hasRoomUpgradeRelation(context)
      || context.permissions?.can_upgrade_room
      || recommendedRoomUpgradeVersion(context),
  );
}

export function isRoomPeopleSettingsVisible(
  context: RoomSettingsContext,
): boolean {
  return Boolean(
    context.knockRequests?.requests.length
    || (!context.room.is_direct && context.knockRequestsError),
  );
}

export function isRoomBridgeSettingsVisible(
  context: RoomSettingsContext,
): boolean {
  return Boolean(context.bridgeState?.events.length);
}

export function isRoomPollHistorySettingsVisible(
  context: RoomSettingsContext,
): boolean {
  return Boolean(context.pollHistoryState?.is_supported);
}
