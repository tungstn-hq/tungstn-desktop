import { commands } from "../../../generated/bindings";
import type {
  CreateRoomRequest,
  GlobalNotificationState,
  RoomAccessPreview,
  RoomSummary,
  RoomVersionsCapability,
  SearchIndexJob,
  SearchIndexStatus,
  SearchResponse,
  SearchScope,
  TimelineEventData,
} from "../../types";
import { unwrap } from "../common";

export async function getRooms(clientId: string): Promise<RoomSummary[]> {
  return unwrap(await commands.getRooms(clientId));
}

export async function getRoomVersionsCapability(
  clientId: string,
): Promise<RoomVersionsCapability> {
  return unwrap(await commands.getRoomVersionsCapability(clientId));
}

export async function getNotificationState(
  clientId: string,
): Promise<GlobalNotificationState> {
  return unwrap(await commands.getNotificationState(clientId));
}

export async function searchMessages(
  clientId: string,
  query: string,
  scope: SearchScope,
  limit: number,
): Promise<SearchResponse> {
  return unwrap(await commands.searchMessages(clientId, query, scope, limit));
}

export async function searchMessagesNext(
  clientId: string,
  searchHandle: string,
): Promise<SearchResponse> {
  return unwrap(await commands.searchMessagesNext(clientId, searchHandle));
}

export async function hydrateSearchResults(
  clientId: string,
  roomId: string,
  eventIds: string[],
): Promise<TimelineEventData[]> {
  return unwrap(
    await commands.hydrateSearchResults(clientId, roomId, eventIds),
  );
}

export async function getSearchIndexStatus(
  clientId: string,
): Promise<SearchIndexStatus> {
  return unwrap(await commands.getSearchIndexStatus(clientId));
}

export async function rebuildSearchIndex(
  clientId: string,
  roomIds?: string[] | null,
  includeOlder = false,
): Promise<SearchIndexJob> {
  return unwrap(await commands.rebuildSearchIndex(clientId, roomIds ?? null, includeOlder));
}

export async function cancelSearchIndexJob(
  clientId: string,
  jobId: string,
): Promise<void> {
  unwrap(await commands.cancelSearchIndexJob(clientId, jobId));
}

export async function getRoom(
  clientId: string,
  roomId: string,
): Promise<RoomSummary> {
  return unwrap(await commands.getRoom(clientId, roomId));
}

export async function createRoomEntry(
  clientId: string,
  request: CreateRoomRequest,
): Promise<string> {
  return unwrap(await commands.createRoomEntry(clientId, request));
}

export async function joinRoomByAddress(
  address: string,
  clientId?: string | null,
  operationId?: string | null,
): Promise<string> {
  return unwrap(
    await commands.joinRoomByAddress(
      clientId ?? null,
      address,
      operationId ?? null,
    ),
  );
}

export async function cancelRoomJoin(operationId: string): Promise<void> {
  unwrap(await commands.cancelRoomJoin(operationId));
}

export async function previewRoomByAddress(
  address: string,
  clientId?: string | null,
): Promise<RoomAccessPreview> {
  return unwrap(await commands.previewRoomByAddress(clientId ?? null, address));
}

export async function knockRoomByAddress(
  address: string,
  clientId?: string | null,
  reason?: string | null,
): Promise<string> {
  return unwrap(
    await commands.knockRoomByAddress(clientId ?? null, address, reason ?? null),
  );
}

export async function createDirectMessage(
  clientId: string,
  userId: string,
): Promise<string> {
  return unwrap(await commands.createDirectMessage(clientId, userId));
}
