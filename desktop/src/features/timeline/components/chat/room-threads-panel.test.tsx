// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listRoomThreads } from "@/core/bridge/rooms";
import { onCoreEvent } from "@/core/bridge/events";
import type { AppEvent, RoomThreadPage, RoomThreadSummary, TimelineEventData } from "@/core/types";
import { textEvent } from "../messages/message-panel-test-utils";
import { RoomThreadsPanel } from "./room-threads-panel";

vi.mock("@/core/bridge/rooms", () => ({ listRoomThreads: vi.fn() }));
vi.mock("@/core/bridge/events", () => ({ onCoreEvent: vi.fn() }));
let host: HTMLDivElement;
let root: Root;
let observe: (event: AppEvent) => void;
const open = vi.fn();
const close = vi.fn();
function row(rootId: string, latestActivity: number): RoomThreadSummary {
  return { rootId, latestActivity, rootSender: null, latestReply: null, content: { type: "Text", body: rootId, format: null, formatted_body: null } };
}
const server = (rows: RoomThreadSummary[], next: string | null = null): RoomThreadPage => ({ source: "server", rows, next });
const vicky = { userId: "@vicky:example.org", name: "Vicky", avatarUrl: null };
const henk = { userId: "@henk:example.org", name: "Henk", avatarUrl: null };
function listedReply(body: string, eventId = "$latest", timestamp = 100) {
  return { ...row("$original", timestamp), rootSender: vicky,
    latestReply: { eventId, sender: henk, timestamp, content: { type: "Text" as const, body, format: null, formatted_body: null } } };
}
function render(clientId = "reader", roomId = "!room", roomEvents?: ReadonlyMap<string, TimelineEventData>, ignoredUserIds?: ReadonlySet<string>) {
  root.render(<RoomThreadsPanel key={JSON.stringify([clientId, roomId])} clientId={clientId} roomId={roomId}
    hidden={false} roomEvents={roomEvents} ignoredUserIds={ignoredUserIds} onOpen={open} onClose={close} />);
}
const ids = () => [...host.querySelectorAll<HTMLElement>("[data-thread-list-root]")].map(el => el.dataset.threadListRoot);
const button = (text: string) => [...host.querySelectorAll("button")].find(b => b.textContent === text)!;
function reply(id: string, timestamp: number, clientId = "reader") {
  observe({ domain: "ThreadListActivity", payload: { client_id: clientId, room_id: "!room", root_id: id, timestamp } });
}
function redact(id: string, clientId = "reader", roomId = "!room") {
  observe({ domain: "RoomEventRedacted", payload: { client_id: clientId, room_id: roomId, event_id: id } });
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(onCoreEvent).mockImplementation(listener => { observe = listener; return () => {}; });
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); });

it("shows the original and latest reply with distinct participants from this thread", async () => {
  vi.mocked(listRoomThreads).mockResolvedValue(server([listedReply("A reply")]));
  const events = [
    textEvent({ id: "$original", senderId: vicky.userId, senderName: vicky.userId }),
    { ...textEvent({ id: "$ignored", senderId: "@ignored:example.org", senderName: "Ignored", timestamp: 30 }), thread_root_event_id: "$original" },
    { ...textEvent({ id: "$older", senderId: "@sam:example.org", senderName: "Sam", timestamp: 50 }), thread_root_event_id: "$original" },
    { ...textEvent({ id: "$latest", senderId: henk.userId, senderName: henk.userId, timestamp: 100 }), thread_root_event_id: "$original" },
    textEvent({ id: "$unrelated", senderName: "Other member" }),
  ];
  await act(async () => render("reader", "!room", new Map(events.map(event => [event.remote_event_id!, event])), new Set(["@ignored:example.org"])));
  const entry = host.querySelector<HTMLButtonElement>("[data-thread-list-root]")!;
  expect(entry.querySelector('[data-slot="item-title"]')?.textContent).toBe("$original");
  const description = entry.querySelector('[data-slot="item-description"]')!;
  expect(description.textContent).toContain("Henk:A reply");
  expect(description.querySelector("time")?.dateTime).toBe(new Date(100).toISOString());
  expect(description.querySelector('[data-slot="avatar"]')).toBeTruthy();
  const group = entry.querySelector('[data-slot="avatar-group"]')!;
  expect(group.getAttribute("aria-label")).toBe("Vicky, Henk, Sam");
  expect(group.querySelectorAll('[data-slot="avatar"]')).toHaveLength(3);
  await act(async () => (group.firstElementChild as HTMLElement).click());
  expect(open).toHaveBeenCalledWith("$original", entry);
});

it("uses a decrypted room bundle when the directory has the same reply encrypted", async () => {
  const summary = listedReply("Unavailable on the server");
  vi.mocked(listRoomThreads).mockResolvedValue(server([{ ...summary,
    latestReply: { ...summary.latestReply, content: { type: "Encrypted", reason: "MissingKey" } } }]));
  const decrypted = textEvent({ id: "A decrypted reply", senderId: henk.userId, senderName: henk.userId, timestamp: 100 });
  const original: TimelineEventData = { ...textEvent({ id: "$original", senderId: vicky.userId, senderName: vicky.name }),
    latest_thread_reply: { state: "Ready", event: decrypted } };
  await act(async () => render("reader", "!room", new Map([["$original", original]])));
  const entry = host.querySelector("[data-thread-list-root]")!;
  expect(entry.textContent).toContain("Henk:A decrypted reply");
  expect(entry.querySelector('[data-slot="avatar-group"]')?.getAttribute("aria-label")).toBe("Vicky, Henk");
});

it("keeps a latest-reply redaction through stale local events and overlapping server pages", async () => {
  const stale = listedReply("Private reply");
  const deleted: RoomThreadSummary = { ...stale, latestReply: { ...stale.latestReply, content: { type: "Redacted" } } };
  vi.mocked(listRoomThreads).mockResolvedValueOnce(server([deleted], "more")).mockResolvedValueOnce(server([stale]));
  const reply = { ...textEvent({ id: "$latest", senderId: henk.userId, senderName: henk.name, timestamp: 100 }), thread_root_event_id: "$original" };
  await act(async () => render("reader", "!room", new Map([["$latest", reply]])));
  await act(async () => button("Load more threads").click());
  const entry = host.querySelector("[data-thread-list-root]")!;
  expect(entry.textContent).toContain("Latest reply unavailable");
  expect(entry.textContent).not.toContain("Private reply");
  expect(entry.querySelector('[data-slot="avatar-group"]')?.getAttribute("aria-label")).toBe("Vicky");
});

it("refreshes an active thread's reply in place and suppresses its predecessor while waiting", async () => {
  vi.useFakeTimers();
  let finish!: (page: RoomThreadPage) => void;
  vi.mocked(listRoomThreads).mockResolvedValueOnce(server([row("$other", 150), listedReply("Old preview")]))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await act(async () => render());
  const entry = host.querySelector<HTMLButtonElement>('[data-thread-list-root="$original"]')!;
  await act(async () => { entry.focus(); reply("$original", 200); });
  expect(entry.textContent).toContain("Latest reply unavailable");
  expect(entry.textContent).not.toContain("Old preview");
  await act(async () => vi.advanceTimersByTimeAsync(151));
  expect(listRoomThreads).toHaveBeenCalledTimes(2);
  expect(host.textContent).not.toContain("Loading threads");
  await act(async () => finish(server([listedReply("New preview", "$new", 200)])));
  expect(ids()).toEqual(["$original", "$other"]);
  expect(document.activeElement).toBe(entry);
  expect(entry.textContent).toContain("Henk:New preview");
  await act(async () => redact("$new"));
  expect(entry.textContent).toContain("Latest reply unavailable");
  expect(entry.querySelector('[data-slot="avatar-group"]')?.getAttribute("aria-label")).toBe("Vicky");
});

it("keeps a focused root and a live reply ahead of a stale overlapping server page", async () => {
  let resolve!: (page: RoomThreadPage) => void;
  vi.mocked(listRoomThreads).mockResolvedValueOnce(server([row("$b", 3), row("$a", 2)], "opaque:/2"))
    .mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await act(async () => render());
  const a = host.querySelector<HTMLButtonElement>('[data-thread-list-root="$a"]')!;
  await act(async () => { button("Load more threads").click(); a.focus(); reply("$a", 5); reply("$a", 5); reply("$x", 100, "other"); });
  expect(listRoomThreads).toHaveBeenLastCalledWith("reader", "!room", "opaque:/2", false);
  expect(document.activeElement).toBe(a);
  await act(async () => resolve(server([row("$a", 2), row("$c", 1)])));
  expect(ids()).toEqual(["$a", "$b", "$c"]);
  expect(document.activeElement).toBe(a);
  await act(async () => a.click());
  expect(open).toHaveBeenCalledWith("$a", a);
  expect(button("Load more threads")).toBeUndefined();
});

it("retries a failed continuation with the same cursor, including after an empty page", async () => {
  vi.mocked(listRoomThreads).mockResolvedValueOnce(server([], "next"))
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(server([row("$a", 1)]));
  await act(async () => render());
  expect(host.textContent).not.toContain("No threads found.");
  await act(async () => button("Load more threads").click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not load threads");
  await act(async () => button("Retry").click());
  expect(vi.mocked(listRoomThreads).mock.calls.map(call => call[2])).toEqual([null, "next", "next"]);
  expect(ids()).toEqual(["$a"]);
});

it("labels bounded local history and can recover a server listing without keeping partial rows", async () => {
  vi.mocked(listRoomThreads).mockResolvedValueOnce({ source: "loaded", rows: [], scannedEvents: 200 })
    .mockResolvedValueOnce(server([row("$old", 3)]));
  await act(async () => render());
  expect(host.querySelector("h2")?.textContent).toBe("Threads in loaded history");
  expect(host.textContent).toContain("No threads found in loaded history.");
  expect(host.textContent).toContain("Older threads may be missing.");
  await act(async () => button("Retry").click());
  expect(host.querySelector("h2")?.textContent).toBe("Threads");
  expect(ids()).toEqual(["$old"]);
});

it("drops a late page after the same room opens in another account", async () => {
  let resolve!: (page: RoomThreadPage) => void;
  vi.mocked(listRoomThreads).mockImplementationOnce(() => new Promise(done => { resolve = done; }))
    .mockResolvedValueOnce(server([row("$other", 3)]));
  await act(async () => render());
  await act(async () => render("other"));
  await act(async () => resolve(server([row("$stale", 1)])));
  expect(ids()).toEqual(["$other"]);
});

it("keeps the continuation available for retry if the server repeats its cursor", async () => {
  vi.mocked(listRoomThreads).mockResolvedValueOnce(server([row("$b", 2)], "again"))
    .mockResolvedValueOnce(server([row("$a", 1)], "again"))
    .mockResolvedValueOnce(server([row("$a", 1)]));
  await act(async () => render());
  await act(async () => button("Load more threads").click());
  expect(host.querySelector('[role="alert"]')).toBeTruthy();
  await act(async () => button("Retry").click());
  expect(ids()).toEqual(["$b", "$a"]);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("replaces a stale listing preview when the room observes the original's redaction", async () => {
  vi.mocked(listRoomThreads).mockResolvedValue(server([row("$original", 2)]));
  await act(async () => render());
  const deleted = { ...textEvent({ id: "$original" }), is_redacted: true };
  await act(async () => render("reader", "!room", new Map([["$original", deleted]])));
  expect(host.querySelector("[data-thread-list-root]")?.textContent).toContain("Message deleted");
  await act(async () => render("reader", "!room", new Map()));
  expect(host.querySelector("[data-thread-list-root]")?.textContent).toContain("Message deleted");
  expect(host.querySelector("[data-thread-list-root]")?.textContent).not.toContain("$original");
});

it("keeps synced redactions through delayed and overlapping pages without moving focus", async () => {
  let first!: (value: RoomThreadPage) => void;
  let more!: (value: RoomThreadPage) => void;
  vi.mocked(listRoomThreads).mockImplementationOnce(() => new Promise(done => { first = done; }))
    .mockImplementationOnce(() => new Promise(done => { more = done; }));
  await act(async () => render());
  await act(async () => {
    redact("$early");
    redact("$keep", "other");
    redact("$keep", "reader", "!another");
    first(server([row("$early", 4), row("$a", 3), row("$keep", 2)], "page2"));
  });
  expect(host.querySelector('[data-thread-list-root="$early"]')?.textContent).toContain("Message deleted");
  expect(host.querySelector('[data-thread-list-root="$keep"]')?.textContent).toContain("$keep");
  const a = host.querySelector<HTMLButtonElement>('[data-thread-list-root="$a"]')!;
  await act(async () => { button("Load more threads").click(); a.focus(); redact("$a"); redact("$reply"); });
  expect(a.textContent).toContain("Message deleted");
  expect(document.activeElement).toBe(a);
  await act(async () => more(server([row("$a", 3), row("$keep", 2), row("$last", 1)])));
  expect(a.textContent).not.toContain("$a");
  expect(ids()).toEqual(["$early", "$a", "$keep", "$last"]);
  expect(document.activeElement).toBe(a);
});

it("keeps a synced redaction when a pending local-history response still carries the original", async () => {
  const stale: RoomThreadPage = { source: "loaded", rows: [row("$a", 1)], scannedEvents: 200 };
  let finish!: (value: RoomThreadPage) => void;
  vi.mocked(listRoomThreads).mockResolvedValueOnce(stale)
    .mockImplementationOnce(() => new Promise(done => { finish = done; }));
  await act(async () => render());
  await act(async () => { button("Retry").click(); redact("$a"); });
  await act(async () => finish(stale));
  expect(host.querySelector("[data-thread-list-root]")?.textContent).toContain("Message deleted");
  expect(ids()).toEqual(["$a"]);
});

it("renders unread and mention dots, ignores own replies, and clears optimistically across pre-echo refreshes", async () => {
  vi.useFakeTimers();
  const unreadRow: RoomThreadSummary = { ...listedReply("Unread reply", "$r1", 100), hasUnread: true, hasMention: false };
  const readRow: RoomThreadSummary = { ...row("$read", 50), hasUnread: false, hasMention: false };
  vi.mocked(listRoomThreads)
    .mockResolvedValueOnce(server([unreadRow, readRow]))
    // Simulated pre-echo refresh where server still reports $r1 as unread before sync echoes m.read.
    .mockResolvedValueOnce(server([unreadRow, readRow]));

  await act(async () => {
    root.render(
      <RoomThreadsPanel
        clientId="reader"
        roomId="!room"
        hidden={false}
        ownUserId="@self:example.org"
        onOpen={open}
        onClose={close}
      />,
    );
  });

  const entry = host.querySelector<HTMLButtonElement>('[data-thread-list-root="$original"]')!;
  expect(entry.dataset.threadUnread).toBe("true");
  expect(entry.querySelector("[data-thread-row-unread-dot]")?.getAttribute("data-mention")).toBeNull();
  expect(entry.querySelector('[data-slot="item-title"]')?.textContent).toBe("$original");
  expect(entry.textContent).toContain("Unread thread");

  // Live highlight notification upgrades dot to mention accent.
  await act(async () => {
    observe({
      domain: "Notification",
      payload: {
        client_id: "reader",
        id: "$r1",
        room_id: "!room",
        thread_root_id: "$original",
        sender_id: henk.userId,
        sender_name: henk.name,
        room_name: "Room",
        body: "ping",
        sender_avatar_url: null,
        room_avatar_url: null,
        mentions_user: true,
        is_direct: false,
        is_noisy: true,
        is_call: false,
        timestamp: 100,
      },
    });
  });
  expect(entry.dataset.threadMention).toBe("true");
  expect(entry.querySelector("[data-thread-row-unread-dot]")?.getAttribute("data-mention")).toBe("true");

  // Local threaded receipt clears immediately and survives a stale pre-echo refresh.
  await act(async () => {
    observe({
      domain: "ThreadReadReceiptUpdated",
      payload: { client_id: "reader", room_id: "!room", root_id: "$original", event_id: "$r1" },
    });
  });
  expect(entry.dataset.threadUnread).toBeUndefined();
  expect(entry.querySelector("[data-thread-row-unread-dot]")).toBeNull();

  await act(async () => {
    observe({ domain: "ResyncNeeded", payload: { missed_events: 1 } });
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(160); });
  expect(entry.dataset.threadUnread).toBeUndefined();

  // Own live reply never marks a thread unread; peer reply does.
  await act(async () => {
    observe({
      domain: "ThreadListActivity",
      payload: {
        client_id: "reader",
        room_id: "!room",
        root_id: "$read",
        timestamp: 120,
        event_id: "$self-reply",
        sender_id: "@self:example.org",
        mentions_user: false,
      },
    });
  });
  const readEntry = host.querySelector<HTMLButtonElement>('[data-thread-list-root="$read"]')!;
  expect(readEntry.dataset.threadUnread).toBeUndefined();

  await act(async () => {
    observe({
      domain: "ThreadListActivity",
      payload: {
        client_id: "reader",
        room_id: "!room",
        root_id: "$read",
        timestamp: 130,
        event_id: "$peer-reply",
        sender_id: henk.userId,
        mentions_user: true,
      },
    });
  });
  expect(readEntry.dataset.threadUnread).toBe("true");
  expect(readEntry.dataset.threadMention).toBe("true");
});
