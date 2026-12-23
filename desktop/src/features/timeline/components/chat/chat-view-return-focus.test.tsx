// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { NavigationHistoryControls, EventNavigationHost, openConversation, useEventNavigation, useNavigationRestoration, useNavigationStore } from "@/features/navigation";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { useIgnoredUsersStore } from "@/stores/ignored-users-store";
import { refreshRoomPermissions } from "@/features/permissions";
import { launchRoom } from "@/test/launch-fixtures";
import { preferenceKeys } from "@/hooks/use-preference";
import type { TimelineSubscription } from "@/core/types";
import { textEvent } from "../messages/message-panel-test-utils";
import { useTimelineStore } from "../../state/timeline-store";
import { ChatView } from "./chat-view";

const mocks = vi.hoisted(() => ({ open: vi.fn(), resolvePin: vi.fn(), membersPreference: "",
  permissions: vi.fn(async () => ({ can_send_message: true })),
  previewRoom: vi.fn(async (): Promise<import("@/core/types").RoomAccessPreview> => { throw new Error("unavailable"); }),
  knockRoom: vi.fn(async () => "!replacement:example.org"),
  cancelKnock: vi.fn(async () => {}),
}));
vi.mock("@/core/bridge/rooms", async (original) => ({
  ...await original<typeof import("@/core/bridge/rooms")>(),
  openRoomTimeline: mocks.open, unsubscribe: vi.fn(async () => {}), closeRoomTimeline: vi.fn(async () => {}),
  getRoomEmoticonState: vi.fn(async () => ({ packs: [] })), getRoomMembers: vi.fn(async () => []),
  getSearchIndexStatus: vi.fn(async () => null), sendTypingNotice: vi.fn(async () => {}),
  listRoomPins: vi.fn(async () => ["$pin"]), getRoomPinPreview: vi.fn(async () => textEvent({ id: "$pin" })),
  resolveEventNavigation: mocks.resolvePin,
  getRoomPermissions: mocks.permissions,
  previewRoomByAddress: mocks.previewRoom,
  knockRoomByAddress: mocks.knockRoom,
  cancelKnockRequest: mocks.cancelKnock,
  sendFullyReadMarker: vi.fn(async () => {}),
  paginateBackward: vi.fn(async (clientId, roomId, options) => ({
    view: { clientId, roomId, scope: { kind: "room" } }, generation: 2, direction: "Backward",
    requestId: options.requestId, requestedLimit: 20, hitBoundary: true, itemCountBefore: 1, itemCountAfter: 1,
    firstItemIdBefore: "$link", firstItemIdAfter: "$link", lastItemIdBefore: "$link", lastItemIdAfter: "$link",
  })),
}));
vi.mock("@/hooks/use-preference", async (original) => ({
  ...await original<typeof import("@/hooks/use-preference")>(),
  usePreference: (key: string, fallback: unknown) => ({ value: key === mocks.membersPreference ? true : fallback, isLoading: false }),
}));
vi.mock("@/hooks/use-window-active", () => ({ useWindowActive: () => true }));
vi.mock("@/hooks/use-media-query", () => ({ useMediaQuery: () => true }));
vi.mock("@/core/platform/local-drafts", () => ({ localDraftApi: () => ({
  read: async () => ({ epoch: "fixture", draft: null }), write: async () => {},
}) }));

it("returns to the focused pin in the predecessor after opening it from old history", async () => {
  const old = launchRoom({ room_id: "!old:example.org", upgrade: {
    predecessor_room_id: null, successor_room_id: "!new:example.org", successor_reason: "Room upgrade",
  } });
  const current = launchRoom({ room_id: "!new:example.org", upgrade: {
    predecessor_room_id: old.room_id, successor_room_id: null, successor_reason: null,
  } });
  const event = textEvent({ id: "$pin" });
  mocks.open.mockImplementation(async (clientId: string, roomId: string) => ({
    view: { clientId, roomId, scope: { kind: "room" } }, generation: 1, initialEvents: [event],
    initialItems: [{ type: "Event", event }], subscriptionId: roomId,
  }));
  mocks.resolvePin.mockResolvedValue({ view: { clientId: "a", roomId: old.room_id, scope: { kind: "room" } },
    eventId: "$pin", displayEventId: "$pin", via: [] });
  useClientStore.setState({ activeClientId: "a", clientIds: ["a"] });
  useRoomStore.setState({ rooms: [old, current], activeRoomId: current.room_id, hasInitialized: true });
  useSpaceStore.setState({ spaces: [], hasInitialized: true, activeSpaceId: null });
  useNavigationStore.setState({ clientId: "a", revision: 0, pending: null,
    destination: { kind: "room", roomId: current.room_id, context: { spaceId: null, otherRooms: true } } });
  function Conversation() {
    useNavigationRestoration();
    const roomId = useRoomStore(s => s.activeRoomId);
    return <><NavigationHistoryControls /><EventNavigationHost />{roomId && <ChatView roomId={roomId} onOpenRoomSettings={() => {}} />}</>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
  try {
    await act(async () => root.render(<Conversation />));
    await act(async () => openConversation(old.client_id, old.room_id, undefined, "room"));
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Pinned messages"]')!.click());
    const pin = container.querySelector<HTMLButtonElement>('[data-pin-event-id="$pin"]')!;
    await act(async () => { pin.focus(); pin.click(); });
    expect(button("Back")).toBe(document.activeElement);
    await act(async () => button("Back").click());
    await vi.waitFor(() => expect(document.activeElement?.getAttribute("data-pin-event-id")).toBe("$pin"));
    expect(useRoomStore.getState().activeRoomId).toBe(old.room_id);
    expect(document.activeElement?.closest("[hidden], [inert]")).toBeNull();
    expect(button("Forward").disabled).toBe(false);
    await act(async () => button("Forward").click());
    expect(mocks.resolvePin).toHaveBeenLastCalledWith("a", old.room_id, "$pin");
    await act(async () => button("Back").click());
    await vi.waitFor(() => expect(document.activeElement?.getAttribute("data-pin-event-id")).toBe("$pin"));
    const upgradeBanner = container.querySelector("[data-timeline-presentation-count]")!.previousElementSibling!;
    const openReplacement = upgradeBanner.querySelector("button")!;
    expect(openReplacement.textContent).toBe("Open replacement");
    await act(async () => openReplacement.click());
    expect(useRoomStore.getState().activeRoomId).toBe(current.room_id);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useTimelineStore.getState().clearAll();
    useEventNavigation.setState({ request: null, returning: null });
  }
});

it.each(["predecessor", "successor"] as const)("shows the banner only for a room with a successor (room has a %s)", async (link) => {
  const room = launchRoom({ upgrade: {
    predecessor_room_id: link === "predecessor" ? "!old:example.org" : null,
    successor_room_id: link === "successor" ? "!replacement:example.org" : null,
    successor_reason: link === "successor" ? "Historical upgrade reason" : null,
  } });
  mocks.open.mockResolvedValue({ view: { clientId: room.client_id, roomId: room.room_id, scope: { kind: "room" } },
    generation: 1, initialItems: [], initialEvents: [], subscriptionId: "layout" });
  mocks.membersPreference = preferenceKeys.membersSidebarOpen;
  useClientStore.setState({ activeClientId: room.client_id });
  useRoomStore.setState({ rooms: [room], activeRoomId: room.room_id });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ChatView roomId={room.room_id} onOpenRoomSettings={() => {}} />));
    const header = container.querySelector("[data-room-header]")!;
    const main = container.querySelector("[data-room-main]")!;
    const timeline = main.querySelector("[data-timeline-presentation-count]")!;
    const banner = timeline.previousElementSibling;
    const composer = main.querySelector('[data-message-composer="room"]')!;
    const column = composer.parentElement!;
    expect(Boolean(composer.querySelector('[contenteditable="true"]'))).toBe(link === "predecessor");
    if (link === "successor") {
      expect(banner?.textContent).toBe("This room has been replaced");
      expect(column.contains(banner)).toBe(true);
    } else {
      expect(banner).toBeNull();
    }
    const divider = main.querySelector('[aria-label="Resize member list width"]')!;
    expect(column.contains(divider)).toBe(false);
    expect(header.nextElementSibling?.contains(divider)).toBe(true);
    expect(header.querySelector("[data-message-search]")).toBeTruthy();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    mocks.membersPreference = "";
    useTimelineStore.getState().clearAll();
  }
});

it("keeps the editor closed while permissions load or fail and restores the draft after posting rights return", async () => {
  const room = launchRoom({ room_id: "!posting:example.org" });
  const { client_id: clientId, room_id: roomId } = room;
  mocks.open.mockResolvedValue({ view: { clientId, roomId, scope: { kind: "room" } },
    generation: 1, initialItems: [], initialEvents: [], subscriptionId: "posting" });
  let fail!: (error: Error) => void;
  mocks.permissions.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  useClientStore.setState({ activeClientId: clientId });
  useRoomStore.setState({ rooms: [room], activeRoomId: roomId });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const composer = () => container.querySelector<HTMLElement>('[data-message-composer="room"]')!;
  const editor = () => composer().querySelector<HTMLElement>('[contenteditable="true"]');
  try {
    await act(async () => root.render(<ChatView roomId={roomId} onOpenRoomSettings={() => {}} />));
    expect(composer().textContent).toContain("Checking posting permissions");
    expect(editor()).toBeNull();
    await act(async () => fail(new Error("offline")));
    expect(composer().textContent).toContain("Couldn’t check your posting permissions");
    expect(editor()).toBeNull();
    await act(async () => composer().querySelector("button")!.click());
    await act(async () => {
      editor()!.textContent = "Keep this draft";
      editor()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    mocks.permissions.mockResolvedValueOnce({ can_send_message: false });
    await act(async () => { await refreshRoomPermissions(clientId, roomId); });
    expect(composer().textContent).toContain("You don’t have permission to post");
    expect(composer().querySelector("button, input, [contenteditable]")).toBeNull();
    await act(async () => { await refreshRoomPermissions(clientId, roomId); });
    expect(editor()?.textContent).toBe("Keep this draft");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useTimelineStore.getState().clearAll();
  }
});

it("waits for ChatView's refreshed non-inert timeline before restoring a link over composer autofocus", async () => {
  // happy-dom does not enforce the browser's inert focus rule. Keep the actual
  // ChatView, Composer, TimelinePanel and focus hooks; emulate only that DOM rule.
  const focus = HTMLElement.prototype.focus;
  const browserFocus = vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement, options) {
    if (!this.closest("[inert]")) focus.call(this, options);
  });
  const source = launchRoom({ room_id: "!source:example.org", is_direct: false });
  const address = "https://matrix.to/#/!destination:example.org/$reply";
  const event = { ...textEvent({ id: "$link" }), content: { type: "Text" as const,
    body: address, formatted_body: `<a href="${address}">Original link</a>`, format: "org.matrix.custom.html" } };
  const snapshot: TimelineSubscription = { view: { clientId: "a", roomId: source.room_id, scope: { kind: "room" } },
    generation: 1, initialItems: [{ type: "Event", event }], initialEvents: [event], subscriptionId: "seed" };
  let finish!: (value: TimelineSubscription) => void;
  mocks.open.mockResolvedValueOnce(snapshot).mockReturnValueOnce(new Promise((done) => { finish = done; }));
  useClientStore.setState({ activeClientId: "a", clientIds: ["a"] });
  // The saved room can mount before its account's ignored-user list arrives.
  useIgnoredUsersStore.getState().reset();
  useRoomStore.setState({ rooms: [source], activeRoomId: source.room_id });
  await useTimelineStore.getState().openTimeline("a", source.room_id);
  const destination = { kind: "room" as const, roomId: source.room_id, context: { spaceId: null, otherRooms: true } };
  useNavigationStore.setState({ clientId: "a", revision: 8, pending: null, destination });
  useEventNavigation.setState({ request: null, returning: { clientId: "a", destination, revision: 8,
    timelineEventId: "$link", linkHref: address, linkOrdinal: 0 } });
  useTimelineStore.getState().requestEventFocus("a", source.room_id, "$link");
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  try {
    await act(async () => root.render(<><EventNavigationHost /><ChatView roomId={source.room_id} onOpenRoomSettings={() => {}} /></>));
    await vi.waitFor(() => expect(container.querySelector("[data-timeline-content-layer][inert] a")).toBeTruthy());
    await act(async () => { await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))); });
    expect(useEventNavigation.getState().returning?.timelineEventId).toBe("$link");
    expect(document.activeElement?.getAttribute("contenteditable")).toBe("true");
    await act(async () => finish({ ...snapshot, generation: 2, subscriptionId: "refreshed" }));
    await vi.waitFor(() => expect(document.activeElement).toBe(container.querySelector(`a[href="${address}"]`)));
    expect(container.querySelector("[data-timeline-content-layer]")?.hasAttribute("inert")).toBe(false);
    expect(useEventNavigation.getState().returning).toBeNull();
  } finally {
    await act(async () => root.unmount()); container.remove(); browserFocus.mockRestore();
    useTimelineStore.getState().clearAll(); useEventNavigation.setState({ request: null, returning: null });
  }
});

it("shows request access in both replacement banner and composer notice for a knockable replacement room", async () => {
  const oldRoom = launchRoom({
    room_id: "!old-knock:example.org",
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: "!private-knock:example.org",
      successor_reason: "Upgraded to v12",
    },
  });
  mocks.open.mockResolvedValue({
    view: { clientId: oldRoom.client_id, roomId: oldRoom.room_id, scope: { kind: "room" } },
    generation: 1,
    initialItems: [],
    initialEvents: [],
    subscriptionId: "knock-upgrade",
  });
  const basePreview = {
    client_id: oldRoom.client_id,
    room_id: "!private-knock:example.org",
    address: "!private-knock:example.org",
    display_name: "Private replacement",
    avatar_url: null,
    topic: null,
    room_type: "Default" as const,
    is_direct: false,
    member_count: 3,
    membership: "Unknown" as const,
    join_rule: "Knock" as const,
    join_rule_raw: "knock",
    allowed_room_ids: [],
    can_join_restricted: false,
  };
  mocks.previewRoom
    .mockResolvedValueOnce(basePreview)
    .mockResolvedValueOnce({ ...basePreview, membership: "Knocked" });
  mocks.knockRoom.mockResolvedValueOnce("!private-knock:example.org");
  useClientStore.setState({ activeClientId: oldRoom.client_id, clientIds: [oldRoom.client_id] });
  useRoomStore.setState({
    rooms: [oldRoom],
    activeRoomId: oldRoom.room_id,
    fetchRooms: vi.fn(async () => {}),
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ChatView roomId={oldRoom.room_id} onOpenRoomSettings={() => {}} />));
    const timeline = container.querySelector("[data-timeline-presentation-count]")!;
    const banner = timeline.previousElementSibling!;
    const composer = container.querySelector('[data-message-composer="room"]')!;
    await vi.waitFor(() => {
      expect(banner.querySelector("button")?.textContent).toBe("Request access");
      expect(composer.querySelector("button")?.textContent).toBe("Request access");
    });

    await act(async () => banner.querySelector("button")!.click());
    expect(mocks.knockRoom).toHaveBeenCalledWith("!private-knock:example.org", oldRoom.client_id);
    await vi.waitFor(() => {
      expect(banner.textContent).toContain("Request pending");
      expect(banner.querySelector("button")?.textContent).toBe("Cancel request");
      expect(composer.textContent).toContain("Request pending");
      expect(composer.querySelector("button")?.textContent).toBe("Cancel request");
    });

    // Once an invite arrives in the room store, both controls switch to Open replacement.
    const invitedReplacement = launchRoom({
      client_id: oldRoom.client_id,
      room_id: "!private-knock:example.org",
      membership: "Invited",
    });
    await act(async () => {
      useRoomStore.setState({ rooms: [oldRoom, invitedReplacement] });
    });
    expect(banner.querySelector("button")?.textContent).toBe("Open replacement");
    expect(composer.querySelector("button")?.textContent).toBe("Open replacement");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useTimelineStore.getState().clearAll();
  }
});

it("opens the previous room from the sticky timeline start banner and returns via Open replacement", async () => {
  const old = launchRoom({
    room_id: "!old-history:example.org",
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: "!new-history:example.org",
      successor_reason: "Room upgrade",
    },
  });
  const current = launchRoom({
    room_id: "!new-history:example.org",
    upgrade: {
      predecessor_room_id: old.room_id,
      successor_room_id: null,
      successor_reason: null,
    },
  });
  const event = textEvent({ id: "$msg" });
  mocks.open.mockImplementation(async (clientId: string, roomId: string) => ({
    view: { clientId, roomId, scope: { kind: "room" } },
    generation: 1,
    initialEvents: [event],
    initialItems: [
      { type: "TimelineStart", timeline_item_id: `start:${roomId}` },
      { type: "Event", event },
    ],
    subscriptionId: roomId,
  }));
  useClientStore.setState({ activeClientId: "a", clientIds: ["a"] });
  useRoomStore.setState({ rooms: [old, current], activeRoomId: current.room_id, hasInitialized: true });
  useSpaceStore.setState({ spaces: [], hasInitialized: true, activeSpaceId: null });
  useNavigationStore.setState({
    clientId: "a",
    revision: 0,
    pending: null,
    destination: { kind: "room", roomId: current.room_id, context: { spaceId: null, otherRooms: true } },
  });
  function Conversation() {
    useNavigationRestoration();
    const roomId = useRoomStore((s) => s.activeRoomId);
    return roomId ? <ChatView roomId={roomId} onOpenRoomSettings={() => {}} /> : null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Conversation />));
    const timeline = container.querySelector("[data-timeline-presentation-count]")!;
    expect(timeline.previousElementSibling).toBeNull();
    expect(timeline.querySelector("[data-timeline-start]")?.textContent).toBe("Beginning of timeline");
    const predecessorNotice = timeline.querySelector<HTMLElement>("[data-timeline-predecessor]")!;
    await vi.waitFor(() => expect(predecessorNotice.dataset.visible).toBe("true"));
    expect(predecessorNotice.textContent).toContain("This room continues an older room");
    const viewPrevious = predecessorNotice.querySelector("button")!;
    expect(viewPrevious.textContent).toBe("View previous room");

    await act(async () => viewPrevious.click());
    await vi.waitFor(() => expect(useRoomStore.getState().activeRoomId).toBe(old.room_id));

    const oldTimeline = container.querySelector("[data-timeline-presentation-count]")!;
    const upgradeBanner = oldTimeline.previousElementSibling!;
    const openReplacement = upgradeBanner.querySelector("button")!;
    expect(openReplacement.textContent).toBe("Open replacement");

    await act(async () => openReplacement.click());
    await vi.waitFor(() => expect(useRoomStore.getState().activeRoomId).toBe(current.room_id));
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useTimelineStore.getState().clearAll();
  }
});

it("shows an unavailable predecessor note in the sticky timeline banner when the previous room is not accessible", async () => {
  const current = launchRoom({
    room_id: "!new-only:example.org",
    upgrade: {
      predecessor_room_id: "!gone-old:example.org",
      successor_room_id: null,
      successor_reason: null,
    },
  });
  mocks.open.mockResolvedValue({
    view: { clientId: current.client_id, roomId: current.room_id, scope: { kind: "room" } },
    generation: 1,
    initialEvents: [],
    initialItems: [{ type: "TimelineStart", timeline_item_id: "start:new-only" }],
    subscriptionId: "new-only",
  });
  useClientStore.setState({ activeClientId: current.client_id, clientIds: [current.client_id] });
  useRoomStore.setState({ rooms: [current], activeRoomId: current.room_id, hasInitialized: true });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ChatView roomId={current.room_id} onOpenRoomSettings={() => {}} />));
    const timeline = container.querySelector("[data-timeline-presentation-count]")!;
    expect(timeline.previousElementSibling).toBeNull();
    const predecessorNotice = timeline.querySelector<HTMLElement>("[data-timeline-predecessor]")!;
    await vi.waitFor(() => expect(predecessorNotice.dataset.visible).toBe("true"));
    expect(predecessorNotice.textContent).toContain("This room continues an older room");
    expect(predecessorNotice.textContent).toContain("Previous room is unavailable on this account.");
    expect(predecessorNotice.querySelector("button")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    useTimelineStore.getState().clearAll();
  }
});
