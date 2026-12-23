import { MemberPresence } from "@/core/types";
import type { AppEvent } from "@/core/types";

const TYPING_TTL_MS = 30_000;

interface PresenceEventDeps {
  setTypingUsers: (roomId: string, userIds: string[]) => void;
  setPresence: (userId: string, presence: MemberPresence, ttlMs: number | null) => void;
}

export function handlePresenceEvent(event: AppEvent, deps: PresenceEventDeps): boolean {
  switch (event.domain) {
    case "TypingChanged":
      deps.setTypingUsers(event.payload.room_id, event.payload.user_ids);
      for (const userId of event.payload.user_ids) {
        deps.setPresence(userId, MemberPresence.Online, TYPING_TTL_MS);
      }
      return true;

    case "PresenceChanged":
      deps.setPresence(event.payload.user_id, event.payload.presence, null);
      return true;

    default:
      return false;
  }
}
