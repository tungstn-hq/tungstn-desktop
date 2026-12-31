import type {
  RoomPowerLevelDefaults,
  RoomPowerLevelDefaultsPatch,
} from "@/core/types";

export type RoomPowerLevelDefaultKey = keyof RoomPowerLevelDefaults;

export const roomPowerLevelDefaultFields = [
  {
    key: "users_default",
    label: "Default member",
    description: "Power level for members without an explicit role.",
  },
  {
    key: "events_default",
    label: "Default message event",
    description: "Power level required for message-like events without an override.",
  },
  {
    key: "state_default",
    label: "Default state event",
    description: "Power level required for room state events without an override.",
  },
  {
    key: "invite",
    label: "Invite",
    description: "Power level required to invite people.",
  },
  {
    key: "kick",
    label: "Kick",
    description: "Power level required to remove members.",
  },
  {
    key: "ban",
    label: "Ban",
    description: "Power level required to ban users.",
  },
  {
    key: "redact",
    label: "Redact",
    description: "Power level required to redact events from others.",
  },
  {
    key: "notifications_room",
    label: "Room notifications",
    description: "Power level required to send room-wide notifications.",
  },
] as const satisfies ReadonlyArray<{
  key: RoomPowerLevelDefaultKey;
  label: string;
  description: string;
}>;

export const commonRoomPowerLevelEvents = [
  "m.room.message",
  "m.room.name",
  "m.room.topic",
  "m.room.avatar",
  "m.room.power_levels",
  "m.room.join_rules",
  "m.room.history_visibility",
  "m.room.canonical_alias",
  "m.room.image_pack",
  "org.matrix.msc3401.call.member",
] as const;

export function powerLevelRoleLabel(powerLevel: number): string {
  if (powerLevel === 100) return "Administrator";
  if (powerLevel === 50) return "Moderator";
  if (powerLevel === 0) return "Member";
  return `Power ${powerLevel}`;
}

export function parsePowerLevelDraft(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;

  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return null;

  return parsed;
}

export function defaultsToDraft(defaults: RoomPowerLevelDefaults): Record<RoomPowerLevelDefaultKey, string> {
  return Object.fromEntries(
    roomPowerLevelDefaultFields.map(({ key }) => [key, String(defaults[key])]),
  ) as Record<RoomPowerLevelDefaultKey, string>;
}

export function buildRoomPowerLevelDefaultsPatch(
  current: RoomPowerLevelDefaults,
  draft: Record<RoomPowerLevelDefaultKey, string>,
): RoomPowerLevelDefaultsPatch | null {
  const patch = Object.fromEntries(
    roomPowerLevelDefaultFields.map(({ key }) => {
      const parsed = parsePowerLevelDraft(draft[key]);
      return [key, parsed === null || parsed === current[key] ? null : parsed];
    }),
  ) as RoomPowerLevelDefaultsPatch;

  return roomPowerLevelDefaultFields.some(({ key }) => patch[key] !== null) ? patch : null;
}

export function hasInvalidPowerLevelDraft(
  draft: Record<RoomPowerLevelDefaultKey, string>,
): boolean {
  return roomPowerLevelDefaultFields.some(({ key }) => parsePowerLevelDraft(draft[key]) === null);
}
