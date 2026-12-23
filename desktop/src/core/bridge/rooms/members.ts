import { commands } from "../../../generated/bindings";
import { getElectronApi } from "../../platform/electron-api";
import { takeUploadGrant } from "../../platform/upload-files";
import type {
  MemberInfo,
  MemberRole,
  Permissions,
  PowerLevelTagInput,
  RoomKnockRequests,
  RoomModerationState,
  RoomPowerLevelDefaultsPatch,
  RoomPowerLevelState,
  RoomPowerLevelTags,
  VoipRoomParticipant,
} from "../../types";
import { rethrowCommandError, unwrap } from "../common";

export async function getRoomPermissions(
  clientId: string,
  roomId: string,
): Promise<Permissions> {
  return unwrap(await commands.getRoomPermissions(clientId, roomId));
}

export async function getRoomMembers(
  clientId: string,
  roomId: string,
): Promise<MemberInfo[]> {
  return unwrap(await commands.getRoomMembers(clientId, roomId));
}

export async function setMemberRole(
  clientId: string,
  roomId: string,
  userId: string,
  role: MemberRole,
): Promise<void> {
  unwrap(await commands.setMemberRole(clientId, roomId, userId, role));
}

export async function getRoomPowerLevels(
  clientId: string,
  roomId: string,
): Promise<RoomPowerLevelState> {
  return unwrap(await commands.getRoomPowerLevels(clientId, roomId));
}

export async function getRoomPowerLevelTags(
  clientId: string,
  roomId: string,
): Promise<RoomPowerLevelTags> {
  return unwrap(await commands.getRoomPowerLevelTags(clientId, roomId));
}

export async function setRoomPowerLevelTags(
  clientId: string,
  roomId: string,
  tags: PowerLevelTagInput[],
): Promise<void> {
  unwrap(await commands.setRoomPowerLevelTags(clientId, roomId, tags));
}

export async function uploadPowerLevelTagIcon(
  clientId: string,
  roomId: string,
  bytes: number[],
  mimeType: string,
): Promise<string> {
  return unwrap(
    await commands.uploadPowerLevelTagIcon(clientId, roomId, bytes, mimeType),
  );
}

export async function uploadPowerLevelTagIconFile(
  clientId: string,
  roomId: string,
  file: File,
): Promise<string> {
  const api = getElectronApi();
  const mimeType = file.type || "application/octet-stream";
  if (api?.uploadPowerLevelTagIconFile) {
    try {
      return await api.uploadPowerLevelTagIconFile({
        ...takeUploadGrant(file),
        clientId,
        roomId,
        file,
        mimeType,
      });
    } catch (error) {
      rethrowCommandError(error);
    }
  }
  const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
  return uploadPowerLevelTagIcon(clientId, roomId, bytes, mimeType);
}

export async function updateRoomPowerLevelDefaults(
  clientId: string,
  roomId: string,
  patch: RoomPowerLevelDefaultsPatch,
): Promise<void> {
  unwrap(await commands.updateRoomPowerLevelDefaults(clientId, roomId, patch));
}

export async function setRoomEventPowerLevel(
  clientId: string,
  roomId: string,
  eventType: string,
  powerLevel?: number | null,
): Promise<void> {
  unwrap(
    await commands.setRoomEventPowerLevel(
      clientId,
      roomId,
      eventType,
      powerLevel ?? null,
    ),
  );
}

export async function setRoomUserPowerLevel(
  clientId: string,
  roomId: string,
  userId: string,
  powerLevel?: number | null,
): Promise<void> {
  unwrap(
    await commands.setRoomUserPowerLevel(
      clientId,
      roomId,
      userId,
      powerLevel ?? null,
    ),
  );
}

export async function getRoomModerationState(
  clientId: string,
  roomId: string,
): Promise<RoomModerationState> {
  return unwrap(await commands.getRoomModerationState(clientId, roomId));
}

export async function muteRoomUser(
  clientId: string,
  roomId: string,
  userId: string,
): Promise<void> {
  unwrap(await commands.muteRoomUser(clientId, roomId, userId));
}

export async function unmuteRoomUser(
  clientId: string,
  roomId: string,
  userId: string,
): Promise<void> {
  unwrap(await commands.unmuteRoomUser(clientId, roomId, userId));
}

export async function kickRoomUser(
  clientId: string,
  roomId: string,
  userId: string,
  reason?: string | null,
): Promise<void> {
  unwrap(await commands.kickRoomUser(clientId, roomId, userId, reason ?? null));
}

export async function banRoomUser(
  clientId: string,
  roomId: string,
  userId: string,
  reason?: string | null,
): Promise<void> {
  unwrap(await commands.banRoomUser(clientId, roomId, userId, reason ?? null));
}

export async function unbanRoomUser(
  clientId: string,
  roomId: string,
  userId: string,
): Promise<void> {
  unwrap(await commands.unbanRoomUser(clientId, roomId, userId));
}

export async function getRoomVoiceParticipants(
  clientId: string,
  roomId: string,
): Promise<VoipRoomParticipant[]> {
  return unwrap(await commands.getRoomVoiceParticipants(clientId, roomId));
}

export async function leaveRoom(clientId: string, roomId: string): Promise<void> {
  unwrap(await commands.leaveRoom(clientId, roomId));
}

export async function acceptInvite(clientId: string, roomId: string): Promise<void> {
  unwrap(await commands.acceptInvite(clientId, roomId));
}

export async function inviteUser(
  clientId: string,
  roomId: string,
  userId: string,
): Promise<void> {
  unwrap(await commands.inviteUser(clientId, roomId, userId));
}

export async function declineInvite(
  clientId: string,
  roomId: string,
  blockSender = false,
): Promise<void> {
  unwrap(await commands.declineInvite(clientId, roomId, blockSender));
}

export async function cancelKnockRequest(
  clientId: string,
  roomId: string,
): Promise<void> {
  unwrap(await commands.cancelKnockRequest(clientId, roomId));
}

export async function getRoomKnockRequests(
  clientId: string,
  roomId: string,
): Promise<RoomKnockRequests> {
  return unwrap(await commands.getRoomKnockRequests(clientId, roomId));
}

export async function acceptKnockRequest(
  clientId: string,
  roomId: string,
  userId: string,
): Promise<void> {
  unwrap(await commands.acceptKnockRequest(clientId, roomId, userId));
}

export async function declineKnockRequest(
  clientId: string,
  roomId: string,
  userId: string,
  reason?: string | null,
): Promise<void> {
  unwrap(
    await commands.declineKnockRequest(clientId, roomId, userId, reason ?? null),
  );
}

export async function banKnockRequest(
  clientId: string,
  roomId: string,
  userId: string,
  reason?: string | null,
): Promise<void> {
  unwrap(await commands.banKnockRequest(clientId, roomId, userId, reason ?? null));
}

export async function markKnockRequestSeen(
  clientId: string,
  roomId: string,
  userId: string,
): Promise<void> {
  unwrap(await commands.markKnockRequestSeen(clientId, roomId, userId));
}
