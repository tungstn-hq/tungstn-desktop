// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { textEvent } from "./message-panel-test-utils";
import { buildMessagePanelRows } from "./message-panel-rows";
import { useDurableReadingPosition } from "./use-durable-reading-position";
import { readPosition, savePosition } from "../../state/reading-position";
import type { ScrollPanel } from "./scroll-panel";

const clientId = "client", roomId = "!room:example.com";
afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

it.each(["scroll", "blur", "pagehide", "leave"])("captures a rendered remote anchor on %s and preserves it during blocked or empty renders", async (trigger) => {
  const visible = textEvent({ id: "$visible" });
  const hidden = { ...textEvent({ id: "$hidden" }), content: { type: "State" as const, state_type: "m.room.topic", description: "topic" } };
  const ignored = { ...textEvent({ id: "$ignored" }), sender_id: "@ignored:example.com" };
  const local = { ...textEvent({ id: "$local" }), remote_event_id: null, is_remote: false };
  const events = [visible, hidden, ignored, local];
  const rows = buildMessagePanelRows({ items: events.map((event) => ({ type: "Event", event })), eventById: new Map(),
    hitStart: false, showStateEvents: false, ignoredUserIds: new Set([ignored.sender_id]) });
  const node = document.createElement("div");
  for (const row of rows) {
    if (row.kind !== "event" || !row.event.remote_event_id) continue;
    const element = document.createElement("div");
    element.dataset.timelineRemoteEventId = row.event.remote_event_id;
    node.append(element);
  }
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  let capture = () => {};
  function Host({ blocked = false }: { blocked?: boolean }) {
    capture = useDurableReadingPosition({ clientId, roomId, events, canFollowLatest: true, positionBlocked: blocked,
      scrollPanelRef: { current: { getScrollNode: () => node, getScrollState: () => ({ stuckAtBottom: true }), isAtBottom: () => true } as unknown as ScrollPanel } });
    return null;
  }
  try {
    await act(async () => root.render(<Host />));
    if (trigger === "scroll") capture();
    else if (trigger === "leave") await act(async () => root.render(null));
    else window.dispatchEvent(new Event(trigger));
    expect(readPosition(clientId, roomId)).toMatchObject({ version: 1, eventId: "$visible", mode: "latest" });
    await act(async () => root.render(<Host blocked />));
    node.innerHTML = '<div data-timeline-remote-event-id="$unseen"></div>';
    capture(); window.dispatchEvent(new Event("blur")); window.dispatchEvent(new Event("pagehide"));
    expect(readPosition(clientId, roomId)?.eventId).toBe("$visible");
    node.replaceChildren();
    await act(async () => root.render(<Host />));
    capture();
    expect(readPosition(clientId, roomId)?.eventId).toBe("$visible");
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it("still accepts existing version-one reading positions", () => {
  const previous = { version: 1 as const, eventId: "$legacy", viewportOffset: 27, latestTimestamp: 4, mode: "latest" as const };
  savePosition(clientId, roomId, previous);
  expect(readPosition(clientId, roomId)).toEqual(previous);
});
