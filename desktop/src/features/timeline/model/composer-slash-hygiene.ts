import type { LocalDraft } from "@/core/platform/local-drafts";

const ME_COMMAND_WITH_TEXT_RE = /^\/me\s+\S/i;

/**
 * Slash commands are local client actions rather than room messages, except
 * `/me <text>` which sends an emote message to the room.
 */
export function shouldSendTypingNoticeForDraft(text: string): boolean {
  const trimmedStart = text.trimStart();
  if (trimmedStart.length === 0) return false;
  if (!trimmedStart.startsWith("/")) return true;
  return ME_COMMAND_WITH_TEXT_RE.test(trimmedStart);
}

/**
 * Ephemeral non-`/me` slash commands (when no reply is attached) should not
 * stamp a `Draft` badge on the room list or flush to encrypted disk storage.
 */
export function isEphemeralSlashCommandDraft(
  draft: Pick<LocalDraft, "text" | "reply">,
): boolean {
  if (draft.reply !== null) return false;
  const trimmedStart = draft.text.trimStart();
  if (!trimmedStart.startsWith("/")) return false;
  return !ME_COMMAND_WITH_TEXT_RE.test(trimmedStart);
}
