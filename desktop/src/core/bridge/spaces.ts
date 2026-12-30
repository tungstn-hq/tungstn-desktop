import { commands } from "../../generated/bindings";
import type {
  MemberInfo,
  RoomDirectoryVisibility,
  RoomModerationState,
  RoomNotificationModeSetting,
  SpaceBranchSnapshot,
  SpaceGuestAccess,
  SpaceHistoryVisibility,
  SpaceJoinRule,
  SpaceNotificationUpdateResult,
  SpaceRailSnapshot,
  SpaceRoomFilter,
  SpaceSettingsState,
  SpaceSummary,
} from "../types";
import { unwrap } from "./common";

export async function getSpaces(clientId: string): Promise<SpaceSummary[]> {
  return unwrap(await commands.getSpaces(clientId));
}

export async function getSpaceRailSnapshot(clientId: string): Promise<SpaceRailSnapshot> {
  return unwrap(await commands.getSpaceRailSnapshot(clientId));
}

export async function getSpaceRoomFilters(
  clientId: string,
): Promise<SpaceRoomFilter[]> {
  return unwrap(await commands.getSpaceRoomFilters(clientId));
}

export async function setSpaceOrder(
  clientId: string,
  orderedSpaceIds: string[],
  generation?: number,
): Promise<void> {
  unwrap(await commands.setSpaceOrder(clientId, orderedSpaceIds, generation));
}

export async function addSpaceChild(
  clientId: string,
  parentSpaceId: string,
  childId: string,
): Promise<void> {
  unwrap(await commands.addSpaceChild(clientId, parentSpaceId, childId));
}

export async function removeSpaceChild(
  clientId: string,
  parentSpaceId: string,
  childId: string,
): Promise<void> {
  unwrap(await commands.removeSpaceChild(clientId, parentSpaceId, childId));
}

export async function getSpaceSettings(
  clientId: string,
  spaceId: string,
): Promise<SpaceSettingsState> {
  return unwrap(await commands.getSpaceSettings(clientId, spaceId));
}

export async function getSpaceMembers(
  clientId: string,
  spaceId: string,
): Promise<MemberInfo[]> {
  return unwrap(await commands.getSpaceMembers(clientId, spaceId));
}

export async function getSpaceModerationState(
  clientId: string,
  spaceId: string,
): Promise<RoomModerationState> {
  return unwrap(await commands.getSpaceModerationState(clientId, spaceId));
}

export async function muteSpaceUser(
  clientId: string,
  spaceId: string,
  userId: string,
): Promise<void> {
  unwrap(await commands.muteSpaceUser(clientId, spaceId, userId));
}

export async function unmuteSpaceUser(
  clientId: string,
  spaceId: string,
  userId: string,
): Promise<void> {
  unwrap(await commands.unmuteSpaceUser(clientId, spaceId, userId));
}

export async function kickSpaceUser(
  clientId: string,
  spaceId: string,
  userId: string,
  reason?: string | null,
): Promise<void> {
  unwrap(await commands.kickSpaceUser(clientId, spaceId, userId, reason ?? null));
}

export async function banSpaceUser(
  clientId: string,
  spaceId: string,
  userId: string,
  reason?: string | null,
): Promise<void> {
  unwrap(await commands.banSpaceUser(clientId, spaceId, userId, reason ?? null));
}

export async function unbanSpaceUser(
  clientId: string,
  spaceId: string,
  userId: string,
): Promise<void> {
  unwrap(await commands.unbanSpaceUser(clientId, spaceId, userId));
}

export async function openSpaceBranch(
  clientId: string,
  spaceId: string,
): Promise<SpaceBranchSnapshot> {
  return unwrap(await commands.openSpaceBranch(clientId, spaceId));
}

export async function getSpaceBranchSnapshot(
  clientId: string,
  branchId: string,
): Promise<SpaceBranchSnapshot> {
  return unwrap(await commands.getSpaceBranchSnapshot(clientId, branchId));
}

export async function paginateSpaceBranch(
  clientId: string,
  branchId: string,
): Promise<SpaceBranchSnapshot> {
  return unwrap(await commands.paginateSpaceBranch(clientId, branchId));
}

export async function resetSpaceBranch(
  clientId: string,
  branchId: string,
): Promise<SpaceBranchSnapshot> {
  return unwrap(await commands.resetSpaceBranch(clientId, branchId));
}

export async function closeSpaceBranch(
  clientId: string,
  branchId: string,
): Promise<void> {
  unwrap(await commands.closeSpaceBranch(clientId, branchId));
}

export async function setSpaceAvatar(
  clientId: string,
  spaceId: string,
  avatarBytes: number[] | null,
  avatarMimeType: string | null,
): Promise<void> {
  unwrap(await commands.setSpaceAvatar(clientId, spaceId, avatarBytes, avatarMimeType));
}

export async function setSpaceBanner(
  clientId: string,
  spaceId: string,
  bannerBytes: number[] | null,
  bannerMimeType: string | null,
): Promise<void> {
  unwrap(await commands.setSpaceBanner(clientId, spaceId, bannerBytes, bannerMimeType));
}

export async function setSpaceJoinRule(
  clientId: string,
  spaceId: string,
  joinRule: SpaceJoinRule,
): Promise<void> {
  unwrap(await commands.setSpaceJoinRule(clientId, spaceId, joinRule));
}

export async function setSpaceGuestAccess(
  clientId: string,
  spaceId: string,
  guestAccess: SpaceGuestAccess,
): Promise<void> {
  unwrap(await commands.setSpaceGuestAccess(clientId, spaceId, guestAccess));
}

export async function setSpaceHistoryVisibility(
  clientId: string,
  spaceId: string,
  historyVisibility: SpaceHistoryVisibility,
): Promise<void> {
  unwrap(
    await commands.setSpaceHistoryVisibility(clientId, spaceId, historyVisibility),
  );
}

export async function setSpaceCanonicalAlias(
  clientId: string,
  spaceId: string,
  canonicalAlias?: string | null,
): Promise<void> {
  unwrap(
    await commands.setSpaceCanonicalAlias(
      clientId,
      spaceId,
      canonicalAlias ?? null,
    ),
  );
}

export async function addSpaceLocalAlias(
  clientId: string,
  spaceId: string,
  alias: string,
): Promise<void> {
  unwrap(await commands.addSpaceLocalAlias(clientId, spaceId, alias));
}

export async function removeSpaceLocalAlias(
  clientId: string,
  spaceId: string,
  alias: string,
): Promise<void> {
  unwrap(await commands.removeSpaceLocalAlias(clientId, spaceId, alias));
}

export async function setSpaceDirectoryVisibility(
  clientId: string,
  spaceId: string,
  visibility: RoomDirectoryVisibility,
): Promise<void> {
  unwrap(await commands.setSpaceDirectoryVisibility(clientId, spaceId, visibility));
}

export async function setSpaceNotificationSetting(
  clientId: string,
  spaceId: string,
  mode: RoomNotificationModeSetting,
): Promise<SpaceNotificationUpdateResult> {
  return unwrap(await commands.setSpaceNotificationSetting(clientId, spaceId, mode));
}
