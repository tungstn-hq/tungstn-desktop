// @vitest-environment happy-dom
import { act, useRef, type ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import { useClientStore } from "@/stores/client-store";
import type { Permissions, TimelineEventData } from "@/core/types";
import { CoreCommandError } from "@/core/bridge/common";
import * as bridge from "@/core/bridge/rooms";
import * as localDrafts from "@/core/platform/local-drafts";
import { draftKey, flushAllDrafts, removeAccountDrafts, useDraftStore } from "../../state/draft-store";
import { readPosition, savePosition } from "../../state/reading-position";
import { closeThread, openThread, receiveThreadDiffs, threadRootChanged, useThreadReader, type ThreadTarget } from "../../state/thread-reader";
import { cleanupEventTileFixture, createEventTileFixture, sharedProps, textEvent, type EventTileFixture } from "../messages/event-tile-test-harness";
import { EventTile } from "../messages/event-tile";
import type { TimelinePanelHandle } from "../messages/timeline-panel";
import { useChatThread } from "./hooks/use-chat-thread";
import { ThreadPane } from "./thread-pane";

vi.mock("@/core/bridge/rooms", async (importOriginal) => ({
  ...await importOriginal<typeof bridge>(),
  openThreadTimeline: vi.fn(), closeThreadTimeline: vi.fn(async () => undefined),
  openRoomTimelineAroundEvent: vi.fn(), paginateForward: vi.fn(),
  sendFullyReadMarker: vi.fn(), sendTimelineReadReceipt: vi.fn(async () => undefined),
  paginateBackward: vi.fn(), resolveThreadRoot: vi.fn(), applyThreadReplyAction: vi.fn(async () => undefined),
}));

const target: ThreadTarget = { clientId: "reader", roomId: "!room:fixture", scope: { kind: "thread", root_event_id: "$root" }, parentGeneration: 1 };
const entry = { ...textEvent({ id: "$entry", body: "Readable reply" }), thread_root_event_id: "$root" };
const display = { autoplayGifs: false, previewMedia: false, previewUrls: false, collapseImagesByDefault: false,
  emojiEntries: [], emoticonMap: new Map(), showStateEvents: false, onFocus: vi.fn(), onClose: vi.fn() };
let fixture: EventTileFixture;
function Pane(props: Pick<ComponentProps<typeof ThreadPane>, "entry" | "root" | "permissions" | "ownUserId" | "readEnabled" | "publicReadReceipt" | "takeOpenRead">) {
  const reader = useThreadReader((state) => state.reader);
  return reader && <UserInfoPopoverProvider><ThreadPane reader={reader} {...display} {...props} /></UserInfoPopoverProvider>;
}
const row = (id: string) => fixture.container.querySelector<HTMLElement>(`[data-timeline-remote-event-id="${id}"]`);
const button = (label: string) => Array.from(fixture.container.querySelectorAll("button")).find((b) => b.textContent === label);
const original = () => textEvent({ id: "$root", body: "Original" });
const waitForPlacement = () => vi.waitFor(() => expect(fixture.container.querySelector('[data-timeline-presentation-settled="true"]')).toBeTruthy());

beforeEach(() => {
  fixture = createEventTileFixture();
  localStorage.clear();
  vi.mocked(bridge.openThreadTimeline).mockResolvedValue({ view: target, generation: 2, initialItems: [], initialEvents: [], subscriptionId: "id" });
});
afterEach(async () => {
  await cleanupEventTileFixture(fixture);
  const active = useThreadReader.getState().reader;
  if (active) closeThread(active.target);
  vi.clearAllMocks();
});

it("reads only a visible confirmed thread row on input and stays silent on mount, sync and refocus", async ({ onTestFinished }) => {
  let focused = true;
  const focus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const y = this.dataset.timelineRemoteEventId === "$outside" ? 600 : 0;
    return new DOMRect(0, y, 400, this.classList.contains("mx_ScrollPanel") ? 500 : 40);
  });
  onTestFinished(() => { focus.mockRestore(); bounds.mockRestore(); });
  const outside = { ...textEvent({ id: "$outside" }), thread_root_event_id: "$root" };
  const initialItems = [original(), entry].map((event) => ({ type: "Event" as const, event }));
  vi.mocked(bridge.openThreadTimeline).mockResolvedValue({ view: target, generation: 2, initialItems, initialEvents: [], subscriptionId: "id" });
  await act(async () => { await openThread(target); fixture.root.render(<Pane readEnabled publicReadReceipt={false} />); });
  await act(async () => receiveThreadDiffs(target, 2, [{ op: "PushBack", value: { type: "Event", event: outside } }]));
  await waitForPlacement();
  const select = (id: string) => row(id)!.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true }));
  const scroller = row("$entry")!.closest(".mx_ScrollPanel")!;
  scroller.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true }));
  expect(bridge.sendTimelineReadReceipt).not.toHaveBeenCalled();
  select("$outside");
  focused = false;
  select("$entry");
  focused = true;
  window.dispatchEvent(new Event("focus"));
  expect(bridge.sendTimelineReadReceipt).not.toHaveBeenCalled();

  select("$entry");
  select("$entry");
  expect(vi.mocked(bridge.sendTimelineReadReceipt).mock.calls).toEqual([[
    { clientId: target.clientId, roomId: target.roomId, scope: target.scope }, 2, "$entry", "m.read.private",
  ]]);
  await act(async () => fixture.root.render(<Pane readEnabled={false} />));
  select("$root");
  expect(bridge.sendTimelineReadReceipt).toHaveBeenCalledOnce();
  expect(bridge.sendFullyReadMarker).not.toHaveBeenCalled();
});

it("highlights an exact old reply instead of restoring another saved position and stays silent on reveal", async () => {
  const focused = { ...target, focusEventId: "$entry", navigationRevision: 9 };
  savePosition(target.clientId, target.roomId, { version: 1, eventId: "$elsewhere", mode: "history", viewportOffset: 15, latestTimestamp: 0 }, "$root");
  vi.mocked(bridge.openRoomTimelineAroundEvent).mockResolvedValue({ view: target, generation: 2,
    initialItems: [original(), entry].map((event) => ({ type: "Event", event })), initialEvents: [], subscriptionId: "focused" });
  await act(async () => { await openThread(focused); fixture.root.render(<Pane readEnabled />); });
  await vi.waitFor(() => expect(row("$entry")?.classList.contains("message-highlight")).toBe(true));
  expect(fixture.container.textContent).not.toContain("saved position is unavailable");
  expect(bridge.sendTimelineReadReceipt).not.toHaveBeenCalled();
  expect(bridge.sendFullyReadMarker).not.toHaveBeenCalled();
  expect(bridge.paginateBackward).not.toHaveBeenCalled();
  expect(button("Show newer replies")).toBeUndefined();
});

it("a room-row Reply in thread cannot restore its selected target after logout during draft loading", async ({ onTestFinished }) => {
  let finishRead!: () => void;
  const read = vi.fn(() => new Promise<{ epoch: string; draft: null }>((resolve) => {
    finishRead = () => resolve({ epoch: "old account", draft: null });
  }));
  const write = vi.fn(async () => {});
  const api = vi.spyOn(localDrafts, "localDraftApi").mockReturnValue({ read, write, archiveThread: vi.fn(),
    list: vi.fn(async () => []), recover: vi.fn(async () => {}), clearAccount: vi.fn(async () => {}) });
  onTestFinished(() => api.mockRestore());
  function RoomRow() {
    const panel = useRef<TimelinePanelHandle>(null);
    const { open } = useChatThread(target.clientId, target.roomId, 1, true, panel, [], true, () => false);
    return <UserInfoPopoverProvider><ol><EventTile event={entry} repliedToEvent={null} isHighlighted={false}
      isPickerOpen={false} showSender sharedProps={sharedProps({ onOpenThread: open })} /></ol></UserInfoPopoverProvider>;
  }
  await act(async () => fixture.root.render(<RoomRow />));
  await act(async () => fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Reply in thread"]')!.click());
  expect(read).toHaveBeenCalledWith(target.clientId, target.roomId, "$root");
  await act(async () => {
    fixture.root.render(null);
    await removeAccountDrafts(target.clientId);
    finishRead();
  });
  await flushAllDrafts();
  expect(useDraftStore.getState().entries[draftKey(target.clientId, target.roomId, "$root")]).toBeUndefined();
  expect(write).not.toHaveBeenCalled();
});

it.each([403, 404])("opens from an authorized reply, keeps it readable on HTTP %i and retries in place", async (status) => {
  const denied = new CoreCommandError({ kind: "MatrixApi", code: null, httpStatusCode: status, matrixErrorCode: null, message: "internal server detail" });
  let refuse!: (error: Error) => void;
  vi.mocked(bridge.resolveThreadRoot).mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; })).mockResolvedValueOnce(original());
  vi.mocked(bridge.paginateBackward).mockRejectedValueOnce(denied).mockResolvedValueOnce({ generation: 2, view: target,
    direction: "Backward", hitBoundary: true, requestedLimit: 20, requestId: "page", itemCountBefore: 0, itemCountAfter: 1,
    firstItemIdBefore: null, lastItemIdBefore: null, firstItemIdAfter: "$entry", lastItemIdAfter: "$entry" });
  await act(async () => { await openThread(target); fixture.root.render(<Pane entry={entry} />); });
  expect(fixture.container.textContent).toContain("Loading thread");
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Close thread");
  expect(row("$entry")?.textContent).toContain("Readable reply");
  await act(async () => refuse(denied));
  expect(fixture.container.querySelector('[role="alert"]')?.textContent).toContain("unavailable");
  expect(fixture.container.textContent).not.toContain(denied.message);
  expect(row("$entry")).toBeTruthy();
  await act(async () => {
    receiveThreadDiffs(target, 2, [{ op: "PushBack", value: { type: "Event", event: entry } }]);
    button("Retry")!.click();
  });
  expect(fixture.container.querySelector('[role="alert"]')).toBeNull();
  expect(row("$root")?.textContent).toContain("Original");
  expect(fixture.container.querySelectorAll('[data-timeline-remote-event-id="$entry"]')).toHaveLength(1);
  expect(button("Load older replies")).toBeUndefined();
  expect(bridge.openThreadTimeline).toHaveBeenCalledTimes(1);
});

it.each([403, 404])("preserves the reply and conceals its cached quote through initial HTTP %i and retry", async (status) => {
  const denied = new CoreCommandError({ kind: "MatrixApi", code: null, httpStatusCode: status, matrixErrorCode: null, message: "concealed" });
  const cached = textEvent({ id: "$root", body: "Stale cached quote" });
  const quoted = { ...entry, reply_to_event_id: "$root", reply_details: { state: "Ready" as const, event: cached } };
  let reopen!: () => void;
  let confirm!: (event: TimelineEventData) => void;
  vi.mocked(bridge.openThreadTimeline).mockRejectedValueOnce(denied).mockReturnValueOnce(new Promise((resolve) => {
    reopen = () => resolve({ view: target, generation: 5, initialItems: [], initialEvents: [], subscriptionId: "retry" });
  }));
  vi.mocked(bridge.resolveThreadRoot).mockReturnValueOnce(new Promise((resolve) => { confirm = resolve; }));
  vi.mocked(bridge.paginateBackward).mockReturnValueOnce(new Promise(() => {}));
  const expectConcealed = () => {
    expect(row("$entry")?.textContent).toContain("Readable reply");
    expect(fixture.container.textContent).not.toContain("Stale cached quote");
    expect(row("$root")).toBeNull();
  };
  await act(async () => { await openThread(target); fixture.root.render(<Pane entry={quoted} />); });
  expect(fixture.container.querySelector('[role="alert"]')?.textContent).toContain("unavailable");
  expectConcealed();
  await act(async () => button("Retry")!.click());
  expect(bridge.openThreadTimeline).toHaveBeenCalledTimes(2);
  expectConcealed();
  await act(async () => reopen());
  expect(bridge.resolveThreadRoot).toHaveBeenCalledWith(target, 5);
  expectConcealed();
  await act(async () => confirm(original()));
  expect(row("$root")?.textContent).toContain("Original");
  expect(row("$entry")?.textContent).toContain("Original");
  expect(fixture.container.textContent).not.toContain("Stale cached quote");
});

it("updates the same encrypted root row on key delivery and conceals it after a redaction", async () => {
  const quoted = { ...entry, reply_to_event_id: "$root", reply_details: { state: "Ready" as const, event: original() } };
  const encrypted: TimelineEventData = { ...original(), content: { type: "Encrypted", reason: "Missing session", cause: "missing_room_key" } };
  vi.mocked(bridge.resolveThreadRoot).mockResolvedValueOnce(encrypted).mockResolvedValueOnce(original());
  vi.mocked(bridge.paginateBackward).mockReturnValueOnce(new Promise(() => {}));
  await act(async () => { await openThread(target); fixture.root.render(<Pane entry={entry} />); });
  await act(async () => fixture.root.render(<Pane entry={quoted} />));
  const placeholder = row("$root");
  expect(placeholder).toBeTruthy();
  expect(placeholder?.textContent).not.toContain("Original");
  await act(async () => threadRootChanged(target, 2, "KeysReceived"));
  expect(row("$root")).toBe(placeholder);
  expect(row("$root")?.textContent).toContain("Original");
  await act(async () => threadRootChanged(target, 2, "Redacted"));
  expect(fixture.container.textContent).toContain("The original message was deleted.");
  expect(fixture.container.textContent).not.toContain("Original");
  expect(row("$entry")).toBeTruthy();
  await act(async () => {
    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(display.onClose).toHaveBeenCalledOnce();
});


const backwardPage = { generation: 2, view: target, direction: "Backward", requestedLimit: 20, requestId: "page",
  itemCountBefore: 0, itemCountAfter: 0, firstItemIdBefore: null, lastItemIdBefore: null, firstItemIdAfter: null, lastItemIdAfter: null } as const;

it("pages forward from a mounted saved reply until the live edge can settle its offset", async ({ onTestFinished }) => {
  const saved = { version: 1, mode: "history", eventId: "$entry", viewportOffset: 12, latestTimestamp: 1 } as const;
  savePosition(target.clientId, target.roomId, saved, "$root");
  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("mx_ScrollPanel") ? 600 : 40;
  });
  const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return 1000 + (parseFloat(this.querySelector("ol")?.style.marginBottom ?? "") || 0);
  });
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const viewport = this.closest<HTMLElement>(".mx_ScrollPanel");
    const y = this.dataset.timelineRemoteEventId === "$entry" ? 900 - (viewport?.scrollTop ?? 0) : 0;
    return new DOMRect(0, y, 800, this === viewport ? 600 : 40);
  });
  onTestFinished(() => { height.mockRestore(); scrollHeight.mockRestore(); bounds.mockRestore(); });
  const initialItems = [original(), entry].map(event => ({ type: "Event" as const, event }));
  vi.mocked(bridge.openRoomTimelineAroundEvent).mockResolvedValueOnce({ view: target, generation: 2,
    initialItems, initialEvents: [], subscriptionId: "focused" });
  let finishPage!: () => void;
  vi.mocked(bridge.paginateForward).mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { finishPage = resolve; });
    const newer = { ...entry, remote_event_id: "$newer", timeline_item_id: "$newer", event_or_transaction_id: "$newer" };
    receiveThreadDiffs(target, 2, [{ op: "PushBack", value: { type: "Event", event: newer } }]);
    return { ...backwardPage, direction: "Forward", hitBoundary: true };
  });
  await act(async () => {
    await openThread(target);
    useThreadReader.setState(({ reader }) => ({ reader: { ...reader!, hitStart: true } }));
    fixture.root.render(<Pane />);
  });
  await act(async () => { await vi.waitFor(() => expect(bridge.paginateForward).toHaveBeenCalledOnce()); });
  expect(bridge.paginateBackward).not.toHaveBeenCalled();
  expect(fixture.container.querySelector("ol")?.style.marginBottom).toBe("");
  await waitForPlacement();
  window.dispatchEvent(new Event("blur"));
  expect(readPosition(target.clientId, target.roomId, "$root")).toEqual(saved);
  await act(async () => finishPage());
  await waitForPlacement();
  expect(fixture.container.textContent).not.toContain("Your saved position is unavailable.");
  window.dispatchEvent(new Event("blur"));
  expect(readPosition(target.clientId, target.roomId, "$root")).toMatchObject({ mode: "latest", eventId: "$newer" });
});

it("reopens at the new latest reply and preserves the old position while only the original is available", async () => {
  const previous = { version: 1, mode: "latest", eventId: "$previous", viewportOffset: 12, latestTimestamp: 1 } as const;
  savePosition(target.clientId, target.roomId, previous, "$root");
  let deliver!: () => void;
  vi.mocked(bridge.paginateBackward).mockResolvedValueOnce({ ...backwardPage, hitBoundary: false }).mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { deliver = resolve; });
    receiveThreadDiffs(target, 2, [{ op: "PushBack", value: { type: "Event", event: entry } }]);
    return { ...backwardPage, hitBoundary: true, itemCountAfter: 1 };
  });
  const close = () => fixture.container.querySelector<HTMLButtonElement>('button[aria-label="Close thread"]')!.click();
  await act(async () => { await openThread(target); fixture.root.render(<Pane root={original()} />); });
  expect(bridge.openRoomTimelineAroundEvent).not.toHaveBeenCalled();
  expect(bridge.paginateBackward).toHaveBeenCalledTimes(2);
  await act(async () => close());
  expect(readPosition(target.clientId, target.roomId, "$root")).toEqual(previous);
  await act(async () => deliver());
  await waitForPlacement();
  await act(async () => close());
  expect(readPosition(target.clientId, target.roomId, "$root")).toMatchObject({ mode: "latest", eventId: "$entry" });
});

it("pages across an empty continuation to restore this thread's saved reply and keeps the room position", async ({ onTestFinished }) => {
  const parked = { version: 1, eventId: "$parked", viewportOffset: -12.25, mode: "history", latestTimestamp: 0 } as const;
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const viewport = this.closest<HTMLElement>(".mx_ScrollPanel");
    const top = this.dataset.timelineRemoteEventId === parked.eventId ? 180 - (viewport?.scrollTop ?? 0) : 0;
    return new DOMRect(0, top, 720, this === viewport ? 400 : 40);
  });
  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("mx_ScrollPanel") ? 400 : 40;
  });
  const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(800);
  onTestFinished(() => bounds.mockRestore());
  onTestFinished(() => height.mockRestore());
  onTestFinished(() => scrollHeight.mockRestore());
  const room = { ...parked, eventId: "$room" };
  savePosition(target.clientId, target.roomId, room);
  savePosition(target.clientId, target.roomId, parked, "$root");
  const recovered = { ...textEvent({ id: parked.eventId, body: "Parked reply" }), thread_root_event_id: "$root" };
  vi.mocked(bridge.openRoomTimelineAroundEvent).mockRejectedValueOnce(new Error("Saved reply is unavailable in context"));
  vi.mocked(bridge.resolveThreadRoot).mockResolvedValueOnce(original());
  vi.mocked(bridge.paginateBackward).mockResolvedValueOnce({ ...backwardPage, hitBoundary: false }).mockImplementationOnce(async () => {
    receiveThreadDiffs(target, 2, [{ op: "PushFront", value: { type: "Event", event: recovered } }]);
    return { ...backwardPage, hitBoundary: true, itemCountAfter: 1 };
  });
  await act(async () => { await openThread(target); fixture.root.render(<Pane entry={entry} />); });
  expect(bridge.openRoomTimelineAroundEvent).toHaveBeenCalledExactlyOnceWith(target.clientId, target.roomId, parked.eventId, null, target.scope, target.parentGeneration);
  expect(bridge.paginateBackward).toHaveBeenCalledTimes(2);
  expect(row(parked.eventId)?.textContent).toContain("Parked reply");
  expect(row(parked.eventId)?.getBoundingClientRect().top).toBe(parked.viewportOffset);
  expect(fixture.container.textContent).not.toContain("Your saved position is unavailable.");
  expect(readPosition(target.clientId, target.roomId)).toEqual(room);
  expect(readPosition(target.clientId, target.roomId, "$other")).toBeNull();
});

it("scrolls through a capped thread in both directions without dropping the visible reply", async ({ onTestFinished }) => {
  const replies = Array.from({ length: 240 }, (_, i) => ({
    ...textEvent({ id: `$reply-${i}` }), timestamp: 1_700_000_000_001 + i, thread_root_event_id: "$root",
  }));
  const initialItems = [original(), ...replies].map(event => ({ type: "Event" as const, event }));
  vi.mocked(bridge.openThreadTimeline).mockResolvedValue({
    view: target, generation: 2, initialItems, initialEvents: [], subscriptionId: "long-thread",
  });
  await act(async () => { await openThread(target); fixture.root.render(<Pane />); });
  const viewport = fixture.container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
  const list = viewport.querySelector("ol")!;
  const rowHeight = 40;
  const viewportHeight = 240;
  const listHeight = () => Math.max(list.children.length * rowHeight, parseFloat(list.style.height) || 0);
  let top = 0;
  Object.defineProperties(viewport, {
    clientHeight: { get: () => viewportHeight }, scrollHeight: { get: listHeight },
    scrollTop: { get: () => top, set: (value: number) => { top = Math.max(0, Math.min(listHeight() - viewportHeight, value)); } },
  });
  Object.defineProperty(list, "clientHeight", { get: listHeight });
  const offset = vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
    return this.parentElement === list ? Array.from(list.children).indexOf(this) * rowHeight : 0;
  });
  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(rowHeight);
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, this.parentElement === list ? this.offsetTop - top : 0, 400, this === viewport ? viewportHeight : rowHeight);
  });
  onTestFinished(() => { bounds.mockRestore(); height.mockRestore(); offset.mockRestore(); });
  await waitForPlacement();
  const rows = () => Array.from(list.querySelectorAll<HTMLElement>(":scope > [data-timeline-remote-event-id]"));
  async function scrollEdge(backwards: boolean) {
    const before = rows();
    const anchor = backwards ? before[1]! : before.at(-8)!;
    const edge = backwards ? before[0] : before.at(-1);
    viewport.scrollTop = anchor.offsetTop + 7;
    const pixel = anchor.getBoundingClientRect().top;
    await act(async () => viewport.dispatchEvent(new Event("scroll")));
    await vi.waitFor(() => {
      const after = rows();
      expect(backwards ? after[0] : after.at(-1)).not.toBe(edge);
      expect(anchor.isConnected).toBe(true);
      expect(Math.abs(anchor.getBoundingClientRect().top - pixel)).toBeLessThanOrEqual(1);
    });
  }
  expect(rows()).toHaveLength(140);
  await scrollEdge(true);
  await scrollEdge(true);
  expect(rows()[0]?.dataset.timelineRemoteEventId).toBe("$root");
  expect(bridge.paginateBackward).not.toHaveBeenCalled();
  await scrollEdge(false);
  await scrollEdge(false);
  expect(rows().at(-1)?.dataset.timelineRemoteEventId).toBe("$reply-239");
  expect(bridge.paginateForward).not.toHaveBeenCalled();
});

it("keeps a streamed redaction after a reset even when the original server response is stale", async () => {
  vi.mocked(bridge.resolveThreadRoot).mockResolvedValue(original());
  vi.mocked(bridge.paginateBackward).mockReturnValueOnce(new Promise(() => {}));
  await act(async () => { await openThread(target); fixture.root.render(<Pane entry={entry} />); });
  const tombstone = { ...original(), is_redacted: true, content: { type: "Redacted" as const } };
  await act(async () => receiveThreadDiffs(target, 2, [{ op: "PushBack", value: { type: "Event", event: tombstone } }]));
  await act(async () => receiveThreadDiffs(target, 2, [{ op: "Clear" }]));
  expect(fixture.container.textContent).toContain("The original message was deleted.");
  expect(fixture.container.textContent).not.toContain("Original");
  expect(bridge.resolveThreadRoot).toHaveBeenCalledOnce();
});

const allowed: Permissions = {
  can_send_message: true, can_react: true, can_redact_own: true, can_redact_others: false,
  can_ban: false, can_kick: false, can_invite: false, can_change_roles: false, can_enable_e2ee: false,
  can_change_visibility: false, can_edit_name: false, can_edit_avatar: false, can_edit_topic: false,
  can_edit_emoticons: false, can_edit_children: false, can_upgrade_room: false,
};

async function renderActions(permissions: Permissions | null, event = entry) {
  await act(async () => fixture.root.render(<Pane entry={event} permissions={permissions} ownUserId={entry.sender_id} />));
}
async function openActions() {
  useClientStore.setState({ myProfile: { user_id: entry.sender_id, device_id: null, display_name: "Alice", avatar_url: null,
    profile_status: null, profile_bio: null, username_style: null, username_style_state: "absent", banner_url: null, member_card_background: null, member_card_background_state: "absent" } });
  vi.mocked(bridge.resolveThreadRoot).mockResolvedValue(original());
  vi.mocked(bridge.paginateBackward).mockReturnValue(new Promise(() => {}));
  await act(async () => {
    await openThread(target);
    receiveThreadDiffs(target, 2, [{ op: "PushBack", value: { type: "Event", event: entry } }]);
  });
  await renderActions(allowed);
  await waitForPlacement();
}
async function hover(id: string) {
  await act(async () => row(id)?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
}
const byLabel = (id: string, label: string) => row(id)?.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

it("retains an edited reply while powers refresh and saves only to the original thread event after a grant", async () => {
  await openActions();
  await hover("$root");
  expect(byLabel("$root", "Edit message")).toBeFalsy();
  await hover("$entry");
  const edit = byLabel("$entry", "Edit message");
  expect(edit).toBeTruthy();
  await act(async () => edit!.click());
  const editor = row("$entry")!.querySelector<HTMLElement>('[data-command-target="composer-input"]')!;
  await act(async () => {
    editor.textContent = "Retain this edit";
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const save = () => row("$entry")!.querySelector<HTMLButtonElement>('[data-testid="inline-message-edit-save"]')!;
  for (const powers of [null, { ...allowed, can_send_message: false }]) {
    await renderActions(powers);
    expect(editor.isConnected).toBe(true);
    expect(editor.textContent).toContain("Retain this edit");
    expect(save().disabled).toBe(true);
    await act(async () => editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(bridge.applyThreadReplyAction).not.toHaveBeenCalled();
  }
  await renderActions(allowed);
  expect(save().disabled).toBe(false);
  await act(async () => save().click());
  expect(bridge.applyThreadReplyAction).toHaveBeenCalledExactlyOnceWith(target, 2, "$entry", expect.objectContaining({ kind: "edit", body: "Retain this edit" }));
});

it("confirms a thread deletion on Shift-click, rechecks powers, and restores focus on cancellation", async () => {
  await openActions();
  await hover("$entry");
  const remove = row("$entry")!.querySelector<HTMLButtonElement>("[data-message-delete]")!;
  expect(remove).toBeTruthy();
  await act(async () => { remove.focus(); remove.dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true })); });
  const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
  const action = (name: string) => Array.from(dialog()!.querySelectorAll("button")).find((b) => b.textContent === name)!;
  expect(dialog()?.textContent).toContain("Readable reply");
  await renderActions({ ...allowed, can_redact_own: false });
  expect(action("Delete").disabled).toBe(true);
  await act(async () => action("Cancel").click());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  expect(dialog()).toBeNull();
  expect(document.activeElement === remove || document.activeElement === row("$entry")).toBe(true);
  expect(bridge.applyThreadReplyAction).not.toHaveBeenCalled();
  await renderActions(allowed);
  await hover("$entry");
  await act(async () => row("$entry")!.querySelector<HTMLButtonElement>("[data-message-delete]")!.click());
  await act(async () => action("Delete").click());
  expect(bridge.applyThreadReplyAction).toHaveBeenCalledExactlyOnceWith(target, 2, "$entry", { kind: "redact" });
});

it("retries a failed reaction against its reply and removes all mutation controls for a tombstone", async () => {
  await openActions();
  const failed = { ...entry, reactions: [{ key: "👍", count: 0, includes_self: false, senders: [], failed: true }] };
  await act(async () => receiveThreadDiffs(target, 2, [{ op: "Set", index: 0, value: { type: "Event", event: failed } }]));
  const retry = Array.from(row("$entry")!.querySelectorAll("button")).find((b) => b.textContent?.includes("Retry"));
  expect(retry).toBeTruthy();
  await act(async () => retry!.click());
  expect(bridge.applyThreadReplyAction).toHaveBeenCalledExactlyOnceWith(target, 2, "$entry", { kind: "toggle_reaction", key: "👍" });
  const deleted = { ...entry, is_redacted: true, content: { type: "Redacted" as const } };
  await act(async () => receiveThreadDiffs(target, 2, [{ op: "Set", index: 0, value: { type: "Event", event: deleted } }]));
  await hover("$entry");
  expect(row("$entry")?.querySelector("[data-message-delete]")).toBeFalsy();
  expect(byLabel("$entry", "Edit message")).toBeFalsy();
  expect(row("$entry")?.textContent).not.toContain("Readable reply");
});

it("keeps a live thread hidden behind opacity-0 until root lookup and initial backward fill settle", async ({ onTestFinished }) => {
  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("mx_ScrollPanel") ? 500 : 40;
  });
  const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(80);
  onTestFinished(() => { height.mockRestore(); scrollHeight.mockRestore(); });

  let resolveRoot!: (event: TimelineEventData) => void;
  let resolvePage!: () => void;
  vi.mocked(bridge.openThreadTimeline).mockResolvedValueOnce({
    view: target, generation: 2, initialItems: [{ type: "Event", event: entry }], initialEvents: [], subscriptionId: "mask",
  });
  vi.mocked(bridge.resolveThreadRoot).mockReturnValueOnce(new Promise((resolve) => { resolveRoot = resolve; }));
  vi.mocked(bridge.paginateBackward).mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => { resolvePage = resolve; });
    const older = { ...textEvent({ id: "$older", body: "Older reply" }), thread_root_event_id: "$root" };
    receiveThreadDiffs(target, 2, [{ op: "PushFront", value: { type: "Event", event: older } }]);
    return { ...backwardPage, hitBoundary: true, itemCountBefore: 1, itemCountAfter: 2 };
  });

  await act(async () => { await openThread(target); fixture.root.render(<Pane />); });
  const contentLayer = () => fixture.container.querySelector<HTMLElement>("[data-timeline-content-layer]");
  expect(contentLayer()?.className).toContain("opacity-0");
  expect(fixture.container.querySelector('[data-timeline-presentation-settled="false"]')).toBeTruthy();

  await vi.waitFor(() => expect(bridge.paginateBackward).toHaveBeenCalledOnce());
  expect(contentLayer()?.className).toContain("opacity-0");

  await act(async () => resolvePage());
  expect(contentLayer()?.className).toContain("opacity-0");

  await act(async () => resolveRoot(original()));
  await waitForPlacement();
  expect(contentLayer()?.className).toContain("opacity-100");
  expect(row("$root")).toBeTruthy();
  expect(row("$older")).toBeTruthy();
  expect(row("$entry")).toBeTruthy();
});

it("keeps a tall live thread with an uncached root pinned to the bottom without triggering a backward load", async ({ onTestFinished }) => {
  const replies = Array.from({ length: 30 }, (_, i) => ({
    ...textEvent({ id: `$tall-${i}`, body: `Reply ${i}` }),
    timestamp: 1_700_000_000_001 + i,
    thread_root_event_id: "$root",
  }));
  let resolveRoot!: (event: TimelineEventData) => void;
  vi.mocked(bridge.openThreadTimeline).mockResolvedValueOnce({
    view: target,
    generation: 2,
    initialItems: replies.map((event) => ({ type: "Event", event })),
    initialEvents: [],
    subscriptionId: "tall-uncached",
  });
  vi.mocked(bridge.resolveThreadRoot).mockReturnValueOnce(new Promise((resolve) => { resolveRoot = resolve; }));

  const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("mx_ScrollPanel") ? 500 : 40;
  });
  const scrollHeight = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("mx_ScrollPanel") ? 1600 : 40;
  });
  onTestFinished(() => { height.mockRestore(); scrollHeight.mockRestore(); });

  await act(async () => { await openThread(target); fixture.root.render(<Pane />); });
  const viewport = fixture.container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
  let top = 0;
  Object.defineProperty(viewport, "scrollTop", {
    configurable: true,
    get: () => top,
    set: (value: number) => { top = Math.max(0, Math.min(1600 - 500, value)); },
  });
  const contentLayer = () => fixture.container.querySelector<HTMLElement>("[data-timeline-content-layer]");
  expect(contentLayer()?.className).toContain("opacity-0");

  await act(async () => resolveRoot(original()));
  await waitForPlacement();
  expect(contentLayer()?.className).toContain("opacity-100");
  expect(bridge.paginateBackward).not.toHaveBeenCalled();
  expect(viewport.scrollTop).toBe(1100);
});

it("sends a thread read receipt on manual open even when pagination enables canRead on the settling commit", async ({ onTestFinished }) => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, 0, 400, this.classList.contains("mx_ScrollPanel") ? 500 : 40);
  });
  onTestFinished(() => { focus.mockRestore(); bounds.mockRestore(); });

  let deliver!: () => void;
  vi.mocked(bridge.paginateBackward).mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => { deliver = resolve; });
    receiveThreadDiffs(target, 2, [{ op: "PushBack", value: { type: "Event", event: entry } }]);
    return { ...backwardPage, hitBoundary: true, itemCountAfter: 1 };
  });

  let pendingOpenRead = true;
  const takeOpenRead = vi.fn(() => {
    if (!pendingOpenRead) return false;
    pendingOpenRead = false;
    return true;
  });

  await act(async () => {
    await openThread(target);
    fixture.root.render(<Pane root={original()} readEnabled publicReadReceipt={false} takeOpenRead={takeOpenRead} />);
  });
  expect(bridge.sendTimelineReadReceipt).not.toHaveBeenCalled();
  expect(takeOpenRead).not.toHaveBeenCalled();

  await act(async () => deliver());
  await waitForPlacement();
  expect(takeOpenRead).toHaveBeenCalledOnce();
  expect(vi.mocked(bridge.sendTimelineReadReceipt).mock.calls).toEqual([[
    { clientId: target.clientId, roomId: target.roomId, scope: target.scope }, 2, "$entry", "m.read.private",
  ]]);
});

it("preserves the open-read token while readEnabled is false and never consumes it for a history resume position", async ({ onTestFinished }) => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, 0, 400, this.classList.contains("mx_ScrollPanel") ? 500 : 40);
  });
  onTestFinished(() => { focus.mockRestore(); bounds.mockRestore(); });

  const initialItems = [original(), entry].map((event) => ({ type: "Event" as const, event }));
  vi.mocked(bridge.openThreadTimeline).mockResolvedValue({
    view: target,
    generation: 2,
    initialItems,
    initialEvents: [],
    subscriptionId: "deferred-open-read",
  });

  let pendingOpenRead = true;
  const takeOpenRead = vi.fn(() => {
    if (!pendingOpenRead) return false;
    pendingOpenRead = false;
    return true;
  });

  await act(async () => {
    await openThread(target);
    fixture.root.render(<Pane readEnabled={false} publicReadReceipt={false} takeOpenRead={takeOpenRead} />);
  });
  await waitForPlacement();
  expect(takeOpenRead).not.toHaveBeenCalled();
  expect(pendingOpenRead).toBe(true);
  expect(bridge.sendTimelineReadReceipt).not.toHaveBeenCalled();

  await act(async () => {
    fixture.root.render(<Pane readEnabled publicReadReceipt={false} takeOpenRead={takeOpenRead} />);
  });
  expect(takeOpenRead).toHaveBeenCalledOnce();
  expect(pendingOpenRead).toBe(false);
  expect(vi.mocked(bridge.sendTimelineReadReceipt).mock.calls).toEqual([[
    { clientId: target.clientId, roomId: target.roomId, scope: target.scope }, 2, "$entry", "m.read.private",
  ]]);

  // Opening with a saved history position must not consume the token or emit an open read receipt.
  vi.mocked(bridge.sendTimelineReadReceipt).mockClear();
  const historyTakeOpenRead = vi.fn(() => true);
  const historyTarget: ThreadTarget = {
    ...target,
    resumePosition: { version: 1, mode: "history", eventId: "$entry", viewportOffset: 0, latestTimestamp: 0 },
  };
  vi.mocked(bridge.openRoomTimelineAroundEvent).mockResolvedValueOnce({
    view: historyTarget,
    generation: 3,
    initialItems,
    initialEvents: [],
    subscriptionId: "history-open-read",
  });
  await act(async () => {
    closeThread(useThreadReader.getState().reader!.target);
  });
  expect(fixture.container.querySelector("aside[data-thread-root-id]")).toBeNull();
  await act(async () => {
    await openThread(historyTarget);
    fixture.root.render(<Pane readEnabled publicReadReceipt={false} takeOpenRead={historyTakeOpenRead} />);
  });
  await waitForPlacement();
  expect(historyTakeOpenRead).not.toHaveBeenCalled();
  expect(bridge.sendTimelineReadReceipt).not.toHaveBeenCalled();
});

it("suppresses the timeline loading overlay when the thread displays an error banner", async () => {
  vi.useFakeTimers();
  try {
    const failed = new CoreCommandError({ kind: "MatrixApi", code: null, httpStatusCode: 500, matrixErrorCode: null, message: "server error" });
    vi.mocked(bridge.resolveThreadRoot).mockRejectedValueOnce(failed);
    vi.mocked(bridge.paginateBackward).mockReturnValueOnce(new Promise(() => {}));

    await act(async () => {
      await openThread(target);
      fixture.root.render(<Pane entry={entry} />);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });

    expect(fixture.container.querySelector('[role="alert"]')?.textContent).toContain("Thread messages could not be loaded.");
    expect(fixture.container.querySelector("[data-timeline-loading-overlay]")?.className).toContain("opacity-0");
  } finally {
    vi.useRealTimers();
  }
});

it("auto-reads live thread replies after 350ms dwell without clicks, respects confirmedThreadReadIds, and never sends m.fully_read", async ({ onTestFinished }) => {
  vi.useFakeTimers();
  let focused = true;
  const focus = vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("mx_ScrollPanel")) {
      return new DOMRect(0, 0, 400, 500);
    }
    const order: Record<string, number> = { $root: 20, $entry: 80, $liveReply: 140 };
    const id = this.dataset.timelineRemoteEventId;
    return new DOMRect(0, id && id in order ? order[id]! : 0, 400, 40);
  });
  onTestFinished(() => {
    focus.mockRestore();
    bounds.mockRestore();
    fixture.container.removeAttribute("inert");
    fixture.container.removeAttribute("aria-hidden");
    vi.useRealTimers();
  });

  const initialItems = [original(), entry].map((event) => ({ type: "Event" as const, event }));
  vi.mocked(bridge.openThreadTimeline).mockResolvedValue({
    view: target,
    generation: 2,
    initialItems,
    initialEvents: [],
    subscriptionId: "auto-thread",
  });

  await act(async () => {
    await openThread(target);
    fixture.root.render(<Pane readEnabled publicReadReceipt={false} />);
  });
  for (let step = 0; step < 12; step += 1) {
    if (fixture.container.querySelector('[data-timeline-presentation-settled="true"]')) break;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16);
    });
  }
  expect(fixture.container.querySelector('[data-timeline-presentation-settled="true"]')).toBeTruthy();
  expect(bridge.sendTimelineReadReceipt).not.toHaveBeenCalled();

  // Dwelling 350ms auto-sends threaded m.read.private (never m.fully_read).
  await act(async () => {
    await vi.advanceTimersByTimeAsync(350);
  });
  expect(vi.mocked(bridge.sendTimelineReadReceipt).mock.calls).toEqual([[
    { clientId: target.clientId, roomId: target.roomId, scope: target.scope },
    2,
    "$entry",
    "m.read.private",
  ]]);
  expect(bridge.sendFullyReadMarker).not.toHaveBeenCalled();

  // Settings overlay (inert + aria-hidden ancestor) blocks auto-read when a new live reply arrives.
  const liveReply = { ...textEvent({ id: "$liveReply", body: "Fresh reply" }), thread_root_event_id: "$root" };
  await act(async () => {
    fixture.container.setAttribute("inert", "");
    fixture.container.setAttribute("aria-hidden", "true");
    receiveThreadDiffs(target, 2, [{ op: "PushBack", value: { type: "Event", event: liveReply } }]);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(bridge.sendTimelineReadReceipt).toHaveBeenCalledTimes(1);

  // Removing Settings overlay inert/aria-hidden while focused automatically wakes auto-read after 350ms for $liveReply.
  await act(async () => {
    fixture.container.removeAttribute("inert");
    fixture.container.removeAttribute("aria-hidden");
    await Promise.resolve();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(350);
  });
  expect(bridge.sendTimelineReadReceipt).toHaveBeenCalledTimes(2);
  expect(bridge.sendTimelineReadReceipt).toHaveBeenLastCalledWith(
    { clientId: target.clientId, roomId: target.roomId, scope: target.scope },
    2,
    "$liveReply",
    "m.read.private",
  );
  expect(bridge.sendFullyReadMarker).not.toHaveBeenCalled();

  // Blur before dwell completes cancels auto-read for another live reply, then focus restores it.
  const blurredReply = { ...textEvent({ id: "$blurredReply", body: "While blurred" }), thread_root_event_id: "$root" };
  await act(async () => {
    focused = false;
    window.dispatchEvent(new Event("blur"));
    receiveThreadDiffs(target, 2, [{ op: "PushBack", value: { type: "Event", event: blurredReply } }]);
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(bridge.sendTimelineReadReceipt).toHaveBeenCalledTimes(2);

  await act(async () => {
    focused = true;
    window.dispatchEvent(new Event("focus"));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(350);
  });
  expect(bridge.sendTimelineReadReceipt).toHaveBeenCalledTimes(3);
  expect(bridge.sendTimelineReadReceipt).toHaveBeenLastCalledWith(
    { clientId: target.clientId, roomId: target.roomId, scope: target.scope },
    2,
    "$blurredReply",
    "m.read.private",
  );
  expect(bridge.sendFullyReadMarker).not.toHaveBeenCalled();
});
