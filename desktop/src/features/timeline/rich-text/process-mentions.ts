//! Post-sanitization HTML transform: replaces Matrix mention anchors with
//! badge button elements that the RichTextContent click handler can intercept,
//! and injects an @room badge when the event carries `m.mentions.room: true`.
//!
//! Follows the Matrix spec (v1.7+): `m.mentions.user_ids` is the authoritative
//! list for who is mentioned. HTML matrix.to links are the *display* layer;
//! the message row handles self-highlighting using the spec field.

import { buttonVariants } from "@/components/ui/button";
import { cn } from "@/lib/utils";

// Matches https://matrix.to/#/@localpart:server (standard Matrix mention URL).
const MENTION_HREF_RE = /^https?:\/\/matrix\.to\/#\/(@[^?&#/]+:[^?&#/]+)/;

const CACHE_MAX = 500;
const cache = new Map<string, string>();
// User mentions inherit the message text size and share Button's focus recipe.
const MENTION_BADGE_BASE_CLASS = cn(buttonVariants({ variant: "ghost", size: "inline" }),
  "mention-badge gap-0 rounded-full border-0 bg-primary/15 px-1.75 text-[length:inherit] font-semibold leading-[inherit] align-baseline text-primary before:content-['@'] before:opacity-70",
);
// The compact self-mention recipe adapts warning contrast to the app theme.
const MENTION_BADGE_SELF_CLASS = cn(
  "mention-badge-self before:opacity-100 bg-warning/30 hover:bg-warning/35 active:bg-warning/40",
  // Lower only lightness, preserving the warning token's hue and chroma.
  "text-[color:oklch(from_var(--color-warning)_0.46_c_h)] hover:text-[color:oklch(from_var(--color-warning)_0.46_c_h)]",
  "dark:bg-warning/15 dark:hover:bg-warning/15 dark:active:bg-warning/15 dark:text-warning dark:hover:text-warning",
);
const MENTION_BADGE_ROOM_CLASS = "mention-badge-room inline-flex items-center rounded-full bg-accent-foreground/10 px-1.75 text-[length:inherit] font-semibold leading-[inherit] align-baseline text-accent-foreground before:content-['@'] before:opacity-70";

export interface MentionContext {
  /** Logged-in user's Matrix ID — used to highlight self-mentions. */
  selfUserId: string | null;
  /**
   * Authoritative mention list from `m.mentions.user_ids`.
   * A user in this set is highlighted as a self-mention even when no
   * matrix.to link is present in the HTML (i.e. "silent mentions").
   */
  mentionedUserIds: readonly string[];
  /** True when `m.mentions.room` is set — renders an @room badge. */
  roomMention: boolean;
}

/**
 * Processes sanitized HTML to make mentions interactive per the Matrix spec:
 *
 * 1. `<a href="matrix.to/#/@user:server">` → `<button class="mention-badge">`
 *    Self-mention class determined by `m.mentions.user_ids` (authoritative),
 *    not by matching the link URL against the logged-in user.
 * 2. `m.mentions.room: true` → prepends an `@room` badge to the content.
 * 3. Anchor text is normalised: leading "@" stripped (Tailwind `before:` class adds it).
 *
 * Must be called AFTER DOMPurify sanitization.
 * Non-mention `<a>` tags are left untouched for the OS-browser click handler.
 */
export function processMentionsHtml(html: string, ctx: MentionContext): string {
  const { selfUserId, mentionedUserIds, roomMention } = ctx;
  const hasLinks = html.includes("matrix.to");

  if (!hasLinks && !roomMention) return html;

  const isSelfMentioned = selfUserId !== null && mentionedUserIds.includes(selfUserId);
  const cacheKey = `${selfUserId ?? ""}:${isSelfMentioned}:${roomMention}:${html}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  const doc = new DOMParser().parseFromString(`<body><div>${html}</div></body>`, "text/html");
  const container = doc.body.firstElementChild;
  if (!container) return html;

  // ── Convert matrix.to user anchors → badge buttons ────────────────────
  if (hasLinks) {
    container.querySelectorAll<HTMLAnchorElement>("a[href]").forEach((anchor) => {
      const href = anchor.getAttribute("href") ?? "";
      const match = MENTION_HREF_RE.exec(href);
      if (!match) return;

      let userId: string;
      try {
        userId = decodeURIComponent(match[1]!);
      } catch {
        return;
      }
      // Highlight only the badge for the logged-in user, and only when that
      // user is actually present in the authoritative mentions list.
      const isThisSelf =
        selfUserId !== null
        && userId === selfUserId
        && mentionedUserIds.includes(selfUserId);

      const btn = doc.createElement("button");
      btn.className = isThisSelf
        ? cn(MENTION_BADGE_BASE_CLASS, MENTION_BADGE_SELF_CLASS)
        : MENTION_BADGE_BASE_CLASS;
      btn.type = "button";
      btn.setAttribute("data-user-id", userId);

      // Strip a leading "@" — pseudo-element classes add it back.
      const rawText = anchor.textContent ?? "";
      btn.textContent = rawText.startsWith("@") ? rawText.slice(1) : rawText;

      anchor.replaceWith(btn);
    });
  }

  // ── Inject @room badge when m.mentions.room is set ────────────────────
  if (roomMention) {
    const roomBtn = doc.createElement("span");
    roomBtn.className = MENTION_BADGE_ROOM_CLASS;
    roomBtn.setAttribute("data-room-mention", "true");
    roomBtn.textContent = "room";
    // Prepend so @room is the first thing readers see.
    container.prepend(roomBtn, doc.createTextNode(" "));
  }

  const result = container.innerHTML;
  cache.set(cacheKey, result);
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  return result;
}
