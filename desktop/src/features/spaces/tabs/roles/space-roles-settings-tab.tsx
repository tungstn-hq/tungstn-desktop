import { PowerLevelSettings } from "@/features/room-settings";

const commonSpacePowerLevelEvents = [
  "m.room.name",
  "m.room.topic",
  "m.room.avatar",
  "m.room.power_levels",
  "m.room.join_rules",
  "m.room.history_visibility",
  "m.room.canonical_alias",
  "m.room.image_pack",
  "m.space.child",
  "m.space.parent",
  "m.room.tombstone",
] as const;

export function SpaceRolesSettingsTab() {
  return <PowerLevelSettings eventDatalistId="space-role-common-events" eventOptions={commonSpacePowerLevelEvents} />;
}
