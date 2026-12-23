// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getRoomPinPreview, listRoomPins, setRoomPin } from "@/core/bridge/rooms";
import { onCoreEvent } from "@/core/bridge/events";
import { avatarCache, avatarCacheUrl } from "@/shared/avatar-cache";
import type { AppEvent, TimelineReplyEventData } from "@/core/types";
import { RoomPinsPanel } from "./room-pins-panel";
import { RoomPinAction, RoomPinsProvider } from "./room-pin-actions";

vi.mock("@/core/bridge/rooms", () => ({ getRoomPinPreview: vi.fn(), listRoomPins: vi.fn(), setRoomPin: vi.fn() }));
vi.mock("@/core/bridge/events", () => ({ onCoreEvent: vi.fn() }));
let host: HTMLDivElement;
let root: Root;
let observe: (event: AppEvent) => void;
const open = vi.fn();
const close = vi.fn();
const data = (body: string): TimelineReplyEventData => ({
  sender_id: "@peer:local", sender_name: "Peer", sender_avatar_url: null, timestamp: 101, is_redacted: false,
  is_edited: false, content: { type: "Text", body, formatted_body: null, format: null },
});
function render(clientId = "reader", canEdit = false, panelOpen = true) {
  root.render(<RoomPinsProvider clientId={clientId} roomId="!room" canEdit={canEdit} panelOpen={panelOpen} panelVisible={panelOpen}>
    <RoomPinAction eventId="$target" />
    {panelOpen && <RoomPinsPanel key={clientId} clientId={clientId} roomId="!room" hidden={false} onClose={close} onOpen={open} />}
  </RoomPinsProvider>);
}
function pins(event_ids: string[], client_id = "reader") {
  observe({ domain: "RoomPinsChanged", payload: { client_id, room_id: "!room", event_ids } });
}
const rows = () => Array.from(host.querySelectorAll<HTMLButtonElement>("[data-pin-event-id]"));
const ids = () => rows().map(row => row.dataset.pinEventId);
function delayed<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(onCoreEvent).mockImplementation(listener => { observe = listener; return () => {}; });
  vi.mocked(getRoomPinPreview).mockImplementation(async (_client, _room, id) => data(id));
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it("uses the room author, avatar and event time in a card with a separate Unpin action", async () => {
  const avatar = "mxc://local/member";
  const src = avatarCacheUrl(avatar, { clientId: "reader", size: "xs", thumbnail: true });
  avatarCache.markOk(src);
  vi.mocked(listRoomPins).mockResolvedValue(["$old", "$unknown"]);
  vi.mocked(getRoomPinPreview).mockResolvedValueOnce({ ...data("Pinned text"), sender_name: "Room nickname", sender_avatar_url: avatar })
    .mockResolvedValueOnce({ ...data("Other pin"), sender_name: "" });
  await act(async () => render("reader", true));
  const [pin, fallback] = rows();
  expect(pin?.dataset.slot).toBe("item");
  expect(pin?.querySelector('[data-slot="item-title"]')?.textContent).toBe("Pinned text");
  expect(pin?.querySelector('[data-slot="item-description"]')?.textContent).toContain("Room nickname");
  expect(pin?.querySelector("img")?.getAttribute("src")).toBe(src);
  expect(pin?.querySelector("time")?.dateTime).toBe(new Date(101).toISOString());
  expect(pin?.querySelector('[data-slot="avatar-group"]')).toBeNull();
  expect(pin?.nextElementSibling?.matches('button[data-pin-action="$old"]')).toBe(true);
  expect(fallback?.querySelector('[data-slot="item-description"]')?.textContent).toContain("@peer:local");
  expect(fallback?.querySelector('[data-slot="avatar-fallback"]')).toBeTruthy();
});

it("subscribes before the initial read and preserves a focused pin through reorder, removal and clear", async () => {
  const initial = delayed<string[]>();
  vi.mocked(listRoomPins).mockReturnValue(initial.promise);
  await act(async () => render());
  expect(host.textContent).toContain("Loading pinned messages");
  await act(async () => { pins(["$a", "$b"]); initial.resolve(["$obsolete"]); });
  expect(ids()).toEqual(["$a", "$b"]);
  const a = rows()[0]!;
  a.focus();
  await act(async () => { pins(["$b", "$a"]); pins([], "other"); });
  expect(rows()[1]).toBe(a);
  expect(document.activeElement).toBe(a);
  await act(async () => a.click());
  expect(open).toHaveBeenCalledWith("$a", a);
  await act(async () => pins(["$b"]));
  expect(document.activeElement).toBe(host.querySelector("[data-close-pins]"));
  await act(async () => pins([]));
  expect(ids()).toEqual([]);
  expect(host.textContent).toContain("No pinned messages.");
});

it("keeps ordered placeholders and prevents a pending preview from reviving deleted text", async () => {
  const pending = delayed<TimelineReplyEventData | null>();
  vi.mocked(listRoomPins).mockResolvedValue(["$a", "$missing", "$locked"]);
  const locked = { ...data("secret"), content: { type: "Encrypted" as const, cause: "missing_room_key" as const, reason: "Missing room key" } };
  vi.mocked(getRoomPinPreview).mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error("forbidden"))
    .mockResolvedValueOnce(locked);
  await act(async () => render());
  await act(async () => {
    observe({ domain: "RoomEventRedacted", payload: { client_id: "reader", room_id: "!room", event_id: "$a" } });
    pending.resolve(data("discard this excerpt"));
  });
  expect(ids()).toEqual(["$a", "$missing", "$locked"]);
  expect(rows().map(row => row.textContent)).toEqual(["Message deleted", "Message unavailable", "Encrypted message unavailable"]);
  expect(host.innerHTML).not.toContain("discard this excerpt");
  for (const row of rows()) row.click();
  expect(open).not.toHaveBeenCalled();
  await act(async () => observe({ domain: "RoomPreviewChanged", payload: { client_id: "reader", room_id: "!room", event_id: null } }));
  expect(rows()[2]?.textContent).toContain("$locked");
  expect(rows()[0]?.textContent).toBe("Message deleted");
});

it("rejects superseded account and membership responses, including removal and re-addition of the same ID", async () => {
  const previous = delayed<TimelineReplyEventData | null>();
  vi.mocked(listRoomPins).mockResolvedValue(["$a"]);
  vi.mocked(getRoomPinPreview).mockReturnValueOnce(previous.promise);
  await act(async () => render());
  await act(async () => { pins([]); pins(["$a"]); });
  await act(async () => previous.resolve(data("old response")));
  expect(rows()[0]?.textContent).toContain("$a");
  expect(host.textContent).not.toContain("old response");
  const oldList = delayed<string[]>();
  vi.mocked(listRoomPins).mockReturnValueOnce(oldList.promise).mockResolvedValueOnce(["$new"]);
  await act(async () => observe({ domain: "ResyncNeeded", payload: { missed_events: 1 } }));
  await act(async () => render("next account"));
  await act(async () => oldList.resolve(["$old"]));
  expect(ids()).toEqual(["$new"]);
});

it("retries an unavailable state read without reporting an empty room", async () => {
  vi.mocked(listRoomPins).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce([]);
  await act(async () => render());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not load pinned messages");
  expect(host.textContent).not.toContain("No pinned messages.");
  await act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === "Retry")!.click());
  expect(host.textContent).toContain("No pinned messages.");
});

it("rereads membership when the current pin state event is redacted", async () => {
  vi.mocked(listRoomPins).mockResolvedValueOnce(["$a"]).mockResolvedValueOnce([]);
  await act(async () => render());
  await act(async () => observe({ domain: "RoomEventRedacted", payload: {
    client_id: "reader", room_id: "!room", event_id: "$state-event",
  } }));
  expect(ids()).toEqual([]);
  expect(host.textContent).toContain("No pinned messages.");
});

it("keeps the latest synced list through pending, rejection, retry and an older acknowledgement", async () => {
  vi.mocked(listRoomPins).mockResolvedValue(["$first"]);
  const button = () => host.querySelector<HTMLButtonElement>('[data-pin-action="$target"]')!;
  let reject!: (error: Error) => void;
  vi.mocked(setRoomPin).mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }));
  await act(async () => render("writer", true, false));
  expect(getRoomPinPreview).not.toHaveBeenCalled();
  await act(async () => { button().click(); button().click(); });
  expect(setRoomPin).toHaveBeenCalledExactlyOnceWith("writer", "!room", "$target", true);
  expect(button().getAttribute("aria-busy")).toBe("true");
  await act(async () => render("writer", true));
  await act(async () => pins(["$peer", "$first"], "writer"));
  await act(async () => reject(new Error("M_FORBIDDEN")));
  expect(ids()).toEqual(["$peer", "$first"]);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not update pinned messages");
  expect(button().getAttribute("aria-disabled")).toBeNull();
  const ack = delayed<string[]>();
  vi.mocked(setRoomPin).mockReturnValueOnce(ack.promise);
  await act(async () => button().click());
  await act(async () => pins(["$target", "$other"], "writer"));
  await act(async () => ack.resolve(["$first", "$target"]));
  expect(ids()).toEqual(["$target", "$other"]);
  expect(button().getAttribute("aria-label")).toBe("Unpin message");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("keeps read access and focus when an unavailable pin loses its write control or is removed", async () => {
  vi.mocked(listRoomPins).mockResolvedValue(["$missing", "unrecognized"]);
  vi.mocked(getRoomPinPreview).mockResolvedValue(null);
  await act(async () => render("writer", true));
  const unpin = () => host.querySelector<HTMLButtonElement>('[data-pin-action="$missing"]')!;
  expect(host.querySelector('[data-pin-action="unrecognized"]')).toBeNull();
  unpin().focus();
  await act(async () => render("writer", false));
  expect(unpin()).toBeNull();
  expect(ids()).toEqual(["$missing", "unrecognized"]);
  expect(document.activeElement).toBe(host.querySelector("[data-close-pins]"));
  await act(async () => render("writer", true));
  vi.mocked(setRoomPin).mockResolvedValue(["unrecognized"]);
  await act(async () => { unpin().focus(); unpin().click(); });
  expect(setRoomPin).toHaveBeenCalledWith("writer", "!room", "$missing", false);
  expect(ids()).toEqual(["unrecognized"]);
  expect(document.activeElement).toBe(host.querySelector("[data-close-pins]"));
});

it("discards a write response after switching accounts", async () => {
  vi.mocked(listRoomPins).mockResolvedValueOnce(["$a"]).mockResolvedValueOnce(["$new"]);
  const ack = delayed<string[]>();
  vi.mocked(setRoomPin).mockReturnValue(ack.promise);
  await act(async () => render("writer", true));
  await act(async () => host.querySelector<HTMLButtonElement>('[data-pin-action="$target"]')!.click());
  await act(async () => render("next", true));
  await act(async () => ack.resolve(["$target"]));
  expect(ids()).toEqual(["$new"]);
});

it("retains pins past the SDK preview cap while limiting concurrent detached fetches", async () => {
  const members = Array.from({ length: 130 }, (_, index) => `$event-${index}`);
  vi.mocked(listRoomPins).mockResolvedValue(members);
  const first = delayed<TimelineReplyEventData | null>();
  vi.mocked(getRoomPinPreview).mockImplementation(() => new Promise(() => {})).mockReturnValueOnce(first.promise);
  await act(async () => render());
  expect(ids()).toEqual(members);
  expect(getRoomPinPreview).toHaveBeenCalledTimes(4);
  expect(rows()[129]?.textContent).toBe("Loading message…");
  await act(async () => first.resolve(data("old event")));
  expect(getRoomPinPreview).toHaveBeenCalledTimes(5);
  expect(rows()[0]?.textContent).toContain("old event");
});
