import {
  Globe,
  Lock,
  MessageSquareText,
  Network,
  Shield,
  Volume2,
  type LucideIcon,
} from "lucide-react";
import type {
  RoomAccessPreview,
  RoomJoinRule,
  RoomSummary,
  RoomType,
  RoomVisibility,
  SpaceRoomFilter,
  SpaceSummary,
} from "@/core/types";
import { RoomType as RoomTypeValue } from "@/core/types";

export type DialogView = "create" | "join" | "existing";
export type JoinAccessMode = "preview" | "join" | "knock" | "pending" | "blocked";

export interface ExistingEntry {
  id: string;
  title: string;
  subtitle: string;
  topic: string | null;
  avatarUrl: string | null;
  kind: "Room" | "Space";
}

export const CREATE_OPTIONS = [
  {
    type: RoomTypeValue.Default,
    labelKey: "roomList.addRoom.options.type.textChat.label",
    labelDefault: "Text Chat",
    descriptionKey: "roomList.addRoom.options.type.textChat.description",
    descriptionDefault: "Messages, files, and persistent history.",
    icon: MessageSquareText,
  },
  {
    type: RoomTypeValue.VoipRoom,
    labelKey: "roomList.addRoom.options.type.voiceChat.label",
    labelDefault: "Voice Chat",
    descriptionKey: "roomList.addRoom.options.type.voiceChat.description",
    descriptionDefault: "Dedicated room for voice calls.",
    icon: Volume2,
  },
  {
    type: RoomTypeValue.Space,
    labelKey: "roomList.addRoom.options.type.space.label",
    labelDefault: "Space",
    descriptionKey: "roomList.addRoom.options.type.space.description",
    descriptionDefault: "Group related text and voice rooms together.",
    icon: Network,
  },
] as const satisfies ReadonlyArray<{
  type: RoomType;
  labelKey: string;
  labelDefault: string;
  descriptionKey: string;
  descriptionDefault: string;
  icon: LucideIcon;
}>;

export const VISIBILITY_OPTIONS = [
  {
    value: "Restricted",
    labelKey: "roomList.addRoom.options.visibility.restricted.label",
    labelDefault: "Restricted",
    descriptionKey: "roomList.addRoom.options.visibility.restricted.description",
    descriptionDefault: "Members of this parent space can join.",
    icon: Shield,
  },
  {
    value: "Private",
    labelKey: "roomList.addRoom.options.visibility.private.label",
    labelDefault: "Private",
    descriptionKey: "roomList.addRoom.options.visibility.private.description",
    descriptionDefault: "Invite-only and hidden from the public directory.",
    icon: Lock,
  },
  {
    value: "Public",
    labelKey: "roomList.addRoom.options.visibility.public.label",
    labelDefault: "Public",
    descriptionKey: "roomList.addRoom.options.visibility.public.description",
    descriptionDefault: "Listed in the public directory.",
    icon: Globe,
  },
] as const satisfies ReadonlyArray<{
  value: RoomVisibility;
  labelKey: string;
  labelDefault: string;
  descriptionKey: string;
  descriptionDefault: string;
  icon: LucideIcon;
}>;

export type CreateOption = (typeof CREATE_OPTIONS)[number];
export type VisibilityOption = (typeof VISIBILITY_OPTIONS)[number];

const COMPLETE_MATRIX_ROOM_ADDRESS_RE = /^[#!][^:\s]+:[^:\s]+\.[a-zA-Z0-9-]{2,}$/;

export function parseMatrixAddress(value: string) {
  let sigil = "";
  if (value.startsWith("!")) sigil = "!";
  else if (value.startsWith("#")) sigil = "#";

  const body = sigil ? value.slice(1) : value;
  const colonIndex = body.indexOf(":");

  if (colonIndex === -1) {
    return { sigil, localPart: body, colon: "", server: "" };
  }

  return {
    sigil,
    localPart: body.slice(0, colonIndex),
    colon: ":",
    server: body.slice(colonIndex + 1),
  };
}

export function isLikelyCompleteMatrixRoomAddress(value: string): boolean {
  return COMPLETE_MATRIX_ROOM_ADDRESS_RE.test(value.trim());
}

export function slugifyRoomAlias(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export const slugifyRoomAliasPlaceholder = slugifyRoomAlias;

export function resolveCreateRoomAliasName(
  name: string,
  roomAliasName: string,
  aliasEditedManually: boolean,
): string {
  return aliasEditedManually ? roomAliasName : slugifyRoomAlias(name);
}

function serverNameFromMatrixId(value?: string | null): string | null {
  const separatorIndex = value?.lastIndexOf(":") ?? -1;
  return value && separatorIndex >= 0 ? value.slice(separatorIndex + 1) : null;
}

function serverNameFromClientId(value?: string | null): string | null {
  if (!value) return null;
  const matrixIdServer = serverNameFromMatrixId(value);
  if (matrixIdServer) return matrixIdServer;

  const separatorIndex = value.lastIndexOf("@");
  return separatorIndex >= 0 ? value.slice(separatorIndex + 1) : null;
}

export function resolveRoomAliasServerName(
  spaceId?: string | null,
  clientId?: string | null,
): string | null {
  return serverNameFromMatrixId(spaceId) ?? serverNameFromClientId(clientId);
}

export function isKnockJoinRule(joinRule: RoomJoinRule): boolean {
  return joinRule === "Knock" || joinRule === "KnockRestricted";
}

export function getJoinAccessMode(preview: RoomAccessPreview | null): JoinAccessMode {
  if (!preview) return "preview";
  if (preview.membership === "Joined" || preview.membership === "Invited") return "join";
  if (preview.membership === "Knocked") return "pending";
  if (preview.join_rule === "Restricted" && !preview.can_join_restricted) return "blocked";
  if (preview.join_rule === "Invite" || preview.join_rule === "Private") return "blocked";
  if (isKnockJoinRule(preview.join_rule) && !preview.can_join_restricted) return "knock";
  return "join";
}

export function getExistingEntries(
  activeSpace: SpaceSummary | null,
  rooms: RoomSummary[],
  spaces: SpaceSummary[],
  roomFilters: SpaceRoomFilter[],
): ExistingEntry[] {
  if (!activeSpace) return [];
  const linkedIds = new Set(
    roomFilters.find(
      (filter) =>
        filter.client_id === activeSpace.client_id
        && filter.space_id === activeSpace.space_id,
    )?.room_ids ?? [],
  );

  const roomEntries = rooms
    .filter((room) => room.client_id === activeSpace.client_id)
    .filter((room) => room.room_id !== activeSpace.space_id)
    .filter((room) => !linkedIds.has(room.room_id))
    .map((room) => ({
      id: room.room_id,
      title: room.display_name,
      subtitle: room.room_id,
      topic: room.topic?.trim() || null,
      avatarUrl: room.avatar_url,
      kind: "Room" as const,
    }));

  const spaceEntries = spaces
    .filter((space) => space.client_id === activeSpace.client_id)
    .filter((space) => space.space_id !== activeSpace.space_id)
    .filter((space) => !linkedIds.has(space.space_id))
    .map((space) => ({
      id: space.space_id,
      title: space.display_name,
      subtitle: space.space_id,
      topic: space.topic?.trim() || null,
      avatarUrl: space.avatar_url,
      kind: "Space" as const,
    }));

  return [...roomEntries, ...spaceEntries].sort((a, b) => a.title.localeCompare(b.title));
}

export function filterExistingEntries(
  entries: ExistingEntry[],
  query: string,
): ExistingEntry[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return entries;

  return entries.filter((entry) => (
    entry.title.toLocaleLowerCase().includes(normalized)
    || entry.subtitle.toLocaleLowerCase().includes(normalized)
    || (entry.topic?.toLocaleLowerCase().includes(normalized) ?? false)
  ));
}

export function getVisibleVisibilityOptions(
  roomType: RoomType,
  activeSpace: SpaceSummary | null,
) {
  return VISIBILITY_OPTIONS
    .filter((option) => roomType !== RoomTypeValue.Space || option.value !== "Restricted")
    .filter((option) => activeSpace || option.value !== "Restricted");
}

export function canEnableE2eeForCreate(
  roomType: RoomType,
  visibility: RoomVisibility,
): boolean {
  return roomType !== RoomTypeValue.Space && visibility !== "Public";
}

export function normalizeCreateEnableE2ee(
  roomType: RoomType,
  visibility: RoomVisibility,
  enableE2ee: boolean,
): boolean {
  return canEnableE2eeForCreate(roomType, visibility) && enableE2ee;
}

export function roomAliasRequiredForCreate(visibility: RoomVisibility): boolean {
  return visibility === "Public";
}

export function normalizeCreateRoomAliasName(
  visibility: RoomVisibility,
  roomAliasName: string,
): string | null {
  const trimmed = roomAliasName.trim();
  return roomAliasRequiredForCreate(visibility) && trimmed ? trimmed : null;
}

export type CreateNameError = "emptyName";
export type CreateAliasError = "emptyAddress";

export interface CreateFormValidationErrors {
  name?: CreateNameError;
  alias?: CreateAliasError;
}

export function validateCreateForm(
  name: string,
  visibility: RoomVisibility,
  effectiveRoomAliasName: string,
): CreateFormValidationErrors {
  const errors: CreateFormValidationErrors = {};
  if (!name.trim()) {
    errors.name = "emptyName";
  }
  if (roomAliasRequiredForCreate(visibility) && !effectiveRoomAliasName.trim()) {
    errors.alias = "emptyAddress";
  }
  return errors;
}

export function canSubmitCreateRequest(
  name: string,
  visibility: RoomVisibility,
  roomAliasName: string,
): boolean {
  const errors = validateCreateForm(name, visibility, roomAliasName);
  return !errors.name && !errors.alias;
}
