export interface MessageNotificationTitlePayload {
  sender_name: string;
  room_name: string;
  is_direct: boolean;
}

function cleanNotificationLabel(value: string): string {
  return value.trim();
}

function labelsReferToSameDisplayName(a: string, b: string): boolean {
  return a.localeCompare(b, undefined, { sensitivity: "base" }) === 0;
}

export function formatMessageNotificationTitle(
  payload: MessageNotificationTitlePayload,
): string {
  const senderName = cleanNotificationLabel(payload.sender_name);
  const roomName = cleanNotificationLabel(payload.room_name);

  if (
    payload.is_direct &&
    senderName &&
    roomName &&
    labelsReferToSameDisplayName(senderName, roomName)
  ) {
    return senderName;
  }

  if (senderName && roomName) return `${senderName} in ${roomName}`;
  if (senderName) return senderName;
  if (roomName) return roomName;
  return "New message";
}
