import { createDirectMessage } from "@/core/bridge/rooms";

export async function openOrCreateDirectMessage({
  clientId,
  userId,
  navigateToRoom,
}: {
  clientId: string;
  userId: string;
  navigateToRoom: (roomId: string) => void;
}): Promise<string> {
  const roomId = await createDirectMessage(clientId, userId);
  navigateToRoom(roomId);
  return roomId;
}
