import { commands } from "../../../generated/bindings";
import type {
  RoomAccessSettingsState,
  RoomBridgeState,
  RoomDirectoryVisibility,
  RoomGuestAccess,
  RoomHistoryVisibility,
  RoomPollHistoryState,
  RoomNotificationModeSetting,
  RoomNotificationSettingsState,
  RoomJoinRule,
} from "../../types";
import { invokeCore, unwrap } from "../common";

export async function setRoomName(
  clientId: string,
  roomId: string,
  name: string,
): Promise<void> {
  unwrap(await commands.setRoomName(clientId, roomId, name));
}

export async function setRoomTopic(
  clientId: string,
  roomId: string,
  topic: string,
): Promise<void> {
  unwrap(await commands.setRoomTopic(clientId, roomId, topic));
}

export async function setRoomAvatar(
  clientId: string,
  roomId: string,
  avatarBytes: number[] | null,
  avatarMimeType: string | null,
): Promise<void> {
  unwrap(await commands.setRoomAvatar(clientId, roomId, avatarBytes, avatarMimeType));
}

export async function upgradeRoom(
  clientId: string,
  roomId: string,
  newVersion: string,
): Promise<string> {
  return unwrap(await commands.upgradeRoom(clientId, roomId, newVersion));
}

export async function getRoomAccessSettings(
  clientId: string,
  roomId: string,
): Promise<RoomAccessSettingsState> {
  return unwrap(await commands.getRoomAccessSettings(clientId, roomId));
}

export async function setRoomJoinRule(
  clientId: string,
  roomId: string,
  joinRule: RoomJoinRule,
): Promise<void> {
  unwrap(await commands.setRoomJoinRule(clientId, roomId, joinRule));
}

export async function setRoomGuestAccess(
  clientId: string,
  roomId: string,
  guestAccess: RoomGuestAccess,
): Promise<void> {
  unwrap(await commands.setRoomGuestAccess(clientId, roomId, guestAccess));
}

export async function setRoomHistoryVisibility(
  clientId: string,
  roomId: string,
  historyVisibility: RoomHistoryVisibility,
): Promise<void> {
  unwrap(
    await commands.setRoomHistoryVisibility(clientId, roomId, historyVisibility),
  );
}

export async function enableRoomEncryption(
  clientId: string,
  roomId: string,
): Promise<void> {
  unwrap(await commands.enableRoomEncryption(clientId, roomId));
}

export async function setRoomCanonicalAlias(
  clientId: string,
  roomId: string,
  canonicalAlias?: string | null,
): Promise<void> {
  unwrap(
    await commands.setRoomCanonicalAlias(
      clientId,
      roomId,
      canonicalAlias ?? null,
    ),
  );
}

export async function addRoomLocalAlias(
  clientId: string,
  roomId: string,
  alias: string,
): Promise<void> {
  unwrap(await commands.addRoomLocalAlias(clientId, roomId, alias));
}

export async function removeRoomLocalAlias(
  clientId: string,
  roomId: string,
  alias: string,
): Promise<void> {
  unwrap(await commands.removeRoomLocalAlias(clientId, roomId, alias));
}

export async function setRoomDirectoryVisibility(
  clientId: string,
  roomId: string,
  visibility: RoomDirectoryVisibility,
): Promise<void> {
  unwrap(await commands.setRoomDirectoryVisibility(clientId, roomId, visibility));
}

export async function getRoomNotificationSettings(
  clientId: string,
  roomId: string,
): Promise<RoomNotificationSettingsState> {
  return unwrap(await commands.getRoomNotificationSettings(clientId, roomId));
}

export async function setRoomNotificationSetting(
  clientId: string,
  roomId: string,
  mode: RoomNotificationModeSetting,
): Promise<void> {
  unwrap(await commands.setRoomNotificationSetting(clientId, roomId, mode));
}

export async function getRoomBridgeState(
  clientId: string,
  roomId: string,
): Promise<RoomBridgeState> {
  return unwrap(await commands.getRoomBridgeState(clientId, roomId));
}

export async function getRoomPollHistoryState(
  clientId: string,
  roomId: string,
): Promise<RoomPollHistoryState> {
  return unwrap(await commands.getRoomPollHistoryState(clientId, roomId));
}

export async function getRoomNotificationMode(
  clientId: string,
  roomId: string,
): Promise<"Notify" | "MentionsOnly" | "DontNotify"> {
  return invokeCore("get_room_notification_mode", { clientId, roomId });
}

export async function setRoomNotificationMode(
  clientId: string,
  roomId: string,
  mode: "Notify" | "MentionsOnly" | "DontNotify",
): Promise<void> {
  await invokeCore("set_room_notification_mode", { clientId, roomId, mode });
}
