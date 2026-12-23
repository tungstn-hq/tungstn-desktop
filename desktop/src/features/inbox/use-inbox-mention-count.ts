import { useMemo } from "react";
import { useClientStore } from "@/stores/client-store";
import { useNotificationStore } from "@/stores/notification-store";
import { useRoomStore } from "@/stores/room-store";
import { inboxRows } from "./inbox-model";

// Counts unread mentions under the default Inbox policy.
export function useInboxMentionCount(): number {
  const clientId = useClientStore((state) => state.activeClientId);
  const rooms = useRoomStore((state) => state.rooms);
  const unread = useNotificationStore((state) => state.roomUnread);
  return useMemo(() => inboxRows({ clientId: clientId ?? "", rooms, unread,
    spaces: [], filters: [], filter: "unread", includeMuted: false })
    .reduce((count, row) => count + row.highlights, 0),
  [clientId, rooms, unread]);
}
