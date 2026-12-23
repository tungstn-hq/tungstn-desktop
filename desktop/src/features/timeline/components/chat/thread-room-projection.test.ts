import { describe, expect, it } from "vitest";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { textEvent } from "@/core/events/handlers/event-handlers-test-fixtures";
import { projectThreadRoots } from "./thread-room-projection";

const row = (id: string, extra: Partial<TimelineEventData> = {}): TimelineItemData =>
  ({ type: "Event", event: { ...textEvent(id, "@reader:fixture", 1), ...extra } });
const none = new Set<string>();
const main = row("$A");
const summary = row("$summary", { thread_reply_count: 8 });
const threaded = row("$threaded", { thread_root_event_id: "$A", reply_to_event_id: "$fallback" });
const ordinary = row("$ordinary", { reply_to_event_id: "$A" });
const missing = row("$missing", { thread_root_event_id: "$outside" });
const encrypted = row("$encrypted", { content: { type: "Encrypted", reason: "missing fixture key" } });
const items = [main, summary, ordinary, missing, encrypted, threaded];

describe("known-root room presentation", () => {
  it("keeps roots, ordinary replies and encrypted events while hiding threaded replies (in-window and off-window)", () => {
    const result = projectThreadRoots(items, none, null, none);
    expect(result.cards.get("$A")).toMatchObject({ count: null, latest: { remote_event_id: "$threaded" } });
    expect(result.cards.get("$summary")).toEqual({ count: 8, latest: null });
    expect(result.items).toEqual([main, summary, ordinary, encrypted]);
    expect(result.cards.has("$missing")).toBe(false);
    expect(projectThreadRoots(items, none, "$threaded", none).items).toEqual([main, summary, ordinary, encrypted, threaded]);
  });

  it("never duplicates an off-window root message at a stray reply's position", () => {
    const original = textEvent("$A", "@vicky:fixture", 1);
    const first = row("$first", {
      thread_root_event_id: "$A",
      reply_to_event_id: "$A",
      reply_details: { state: "Ready", event: original },
    });
    const second = row("$second", { thread_root_event_id: "$A", timestamp: 3 });
    const latest = textEvent("$latest", "@henk:fixture", 4);
    const updates = new Map([["$A", { count: 5, latest }]]);

    const hidden = projectThreadRoots([first, second], none, null, none, null, undefined, updates);
    expect(hidden.items).toEqual([]);
    expect(hidden.cards.size).toBe(0);

    const focused = projectThreadRoots([first, second], none, "$second", none, null, undefined, updates);
    expect(focused.items).toEqual([second]);
    expect(focused.cards.get("$second")).toEqual({
      count: 5,
      latest,
      context: { rootId: "$A", original },
    });

    const mounted = projectThreadRoots([main, first, second], none, null, none, null, undefined, updates);
    expect(mounted.items).toEqual([main]);
    expect(mounted.cards.get("$A")).toEqual({ count: 5, latest });
  });

  it("retains a reply when editing it, focusing it, or when its thread failed to open, and suppresses root card while editing root", () => {
    expect(projectThreadRoots(items, none, null, new Set(["$A"])).items).toContain(threaded);
    expect(projectThreadRoots(items, none, null, none, "$threaded").items).toContain(threaded);
    const editingRoot = projectThreadRoots(items, none, null, none, "$A");
    expect(editingRoot.cards.has("$A")).toBe(false);
    expect(editingRoot.items).not.toContain(threaded);
  });

  it("attaches unread and mention flags onto in-window thread root cards", () => {
    const unread = new Map([
      ["$A", { hasMention: false }],
      ["$summary", { hasMention: true }],
    ]);
    const result = projectThreadRoots(items, none, null, none, null, undefined, undefined, unread);
    expect(result.cards.get("$A")).toMatchObject({ hasUnread: true, hasMention: false });
    expect(result.cards.get("$summary")).toEqual({ count: 8, latest: null, hasUnread: true, hasMention: true });
  });

  it("keeps A's queued local echo reachable after leaving A and collapses it while A owns the composer", () => {
    const local = row("txn", { is_remote: false, remote_event_id: null, transaction_id: "txn", thread_root_event_id: "$A" });
    const pending = [main, local];
    expect(projectThreadRoots(pending, none, null, none, null, "$A").items).toEqual([main]);
    expect(projectThreadRoots(pending, none, null, none, null, "$B").items).toEqual(pending);
    expect(projectThreadRoots(pending, none, null, none, null, "$B").cards.has("txn")).toBe(false);
  });
});
