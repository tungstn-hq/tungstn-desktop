import { useEffect } from "react";
import type { ListItem } from "./skeleton-item";

interface UseReplyDetailsArgs {
  clientId: string;
  roomId: string;
  listItems: ListItem[];
  fetchReplyDetails: (
    clientId: string,
    roomId: string,
    replyingEventId: string,
  ) => Promise<void>;
}

export function useReplyDetails({
  clientId,
  roomId,
  listItems,
  fetchReplyDetails,
}: UseReplyDetailsArgs): void {
  useEffect(() => {
    if (!clientId) return;

    const replyingEventIds = new Set<string>();
    for (const item of listItems) {
      if (item.kind !== "event") continue;
      const event = item.event;
      if (
        event.reply_details?.state !== "Unavailable"
        || !event.is_remote
        || !event.remote_event_id
      ) {
        continue;
      }
      replyingEventIds.add(event.remote_event_id);
    }

    for (const replyingEventId of replyingEventIds) {
      void fetchReplyDetails(clientId, roomId, replyingEventId).catch((error: unknown) => {
        console.error("Failed to fetch reply details:", error);
      });
    }
  }, [clientId, fetchReplyDetails, listItems, roomId]);
}
