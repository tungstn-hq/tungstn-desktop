import { useEffect, useMemo, useRef, useState } from "react";
import { listMessageReactions } from "@/core/bridge/rooms";
import type { MessageReaction, ReactionGroup } from "@/core/types";
import { sanitizeReactionShortcode } from "./reaction-key";

interface ReactionRead {
  rows: MessageReaction[];
  status: "loading" | "ready" | "error";
}

// The dialog is keyed by account, room and message. Keep partial pages for a retry
// only while that dialog is open.
export function useMessageReactions(clientId: string, roomId: string, eventId: string, live: ReactionGroup[]) {
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<ReactionRead>({ rows: [], status: "loading" });
  const resume = useRef<{ from: string | null; rows: MessageReaction[] } | null>(null);
  const seenLive = useRef(new Map<string, Set<string>>());

  // A previously observed sender disappearing from the timeline is a live removal,
  // even if an earlier page of historical annotations still contains that sender.
  useEffect(() => {
    for (const { key, senders } of live) {
      const known = seenLive.current.get(key) ?? new Set<string>();
      for (const sender of senders) known.add(sender);
      seenLive.current.set(key, known);
    }
  }, [live]);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      let from = resume.current?.from ?? null;
      const rows = resume.current?.rows.slice() ?? [];
      const cursors = new Set<string>(from === null ? [] : [from]);
      // Publish growing batches so a long list fills in without rebuilding it
      // from scratch for every 100 senders.
      let publishAt = Math.max(1, rows.length * 2);
      try {
        do {
          const page = await listMessageReactions(clientId, roomId, eventId, from);
          if (cancelled) return;
          rows.push(...page.reactions);
          from = page.nextBatch;
          if (from !== null) {
            if (cursors.has(from)) throw new Error("Repeated reaction page");
            cursors.add(from);
            if (rows.length >= publishAt) {
              setRead({ rows: rows.slice(), status: "loading" });
              publishAt = rows.length * 2;
            }
          }
        } while (from !== null);
        resume.current = null;
        setRead({ rows, status: "ready" });
      } catch {
        if (cancelled) return;
        resume.current = { from, rows };
        setRead({ rows, status: "error" });
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [clientId, roomId, eventId, attempt]);

  const details = useMemo(() => {
    const byKey = new Map(live.map(({ key, senders }) => [key, new Set(senders)]));
    const profiles = new Map<string, Pick<MessageReaction, "displayName" | "avatarUrl">>();
    const shortcodes = new Map<string, string>();
    for (const row of read.rows) {
      if (row.displayName || row.avatarUrl) {
        const previous = profiles.get(row.sender);
        profiles.set(row.sender, {
          displayName: row.displayName ?? previous?.displayName ?? null,
          avatarUrl: row.avatarUrl ?? previous?.avatarUrl ?? null,
        });
      }
      if (!shortcodes.has(row.key)) {
        const sanitized = sanitizeReactionShortcode(row.shortcode);
        if (sanitized) shortcodes.set(row.key, sanitized);
      }
      if (seenLive.current.get(row.key)?.has(row.sender)) continue;
      const senders = byKey.get(row.key) ?? new Set<string>();
      senders.add(row.sender);
      byKey.set(row.key, senders);
    }
    const groups = Array.from(byKey, ([key, senders]) => ({ key, senders: Array.from(senders) }))
      .filter(group => group.senders.length > 0)
      .sort((a, b) => b.senders.length - a.senders.length);
    return { groups, profiles, shortcodes };
  }, [live, read.rows]);

  function retry() {
    setRead(current => ({ ...current, status: "loading" }));
    setAttempt(current => current + 1);
  }

  return { ...details, status: read.status, retry };
}
