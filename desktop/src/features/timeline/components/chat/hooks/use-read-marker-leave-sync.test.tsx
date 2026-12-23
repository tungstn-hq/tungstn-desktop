// @vitest-environment happy-dom
import { act, useCallback, useLayoutEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import { useClientStore } from "@/stores/client-store";
import type { TimelineEventData, TimelineItemData } from "@/core/types";
import { item, textEvent } from "../../messages/message-panel-test-utils";
import { TimelinePanel } from "../../messages/timeline-panel";
import { useTimelineReadMarker } from "../../messages/use-timeline-read-marker";
import { advancePendingReadMarkerTarget } from "../../messages/timeline-read-marker";
import { useReadMarkerLeaveSync } from "./use-read-marker-leave-sync";
import { useTimelineReadReceipts } from "./use-timeline-read-receipts";

const bridgeMocks = vi.hoisted(() => ({
    sendFullyReadMarker: vi.fn(),
    sendTimelineReadReceipt: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
    sendFullyReadMarker: (...args: unknown[]) => bridgeMocks.sendFullyReadMarker(...args),
    sendTimelineReadReceipt: (...args: unknown[]) => bridgeMocks.sendTimelineReadReceipt(...args),
}));

const MAIN_SCOPE = { kind: "room" } as const;
const READ_MARKER_ITEM: TimelineItemData = { type: "ReadMarker", timeline_item_id: "sdk-read-marker" };

function stateAclEvent(id: string, senderId = "@admin:example.com"): TimelineEventData {
    return {
        ...textEvent({ id, senderId }),
        content: {
            type: "State",
            state_type: "m.room.server_acl",
            description: "Updated server ACLs",
        },
    };
}

function redactedEvent(id: string, senderId = "@bob:example.com"): TimelineEventData {
    return {
        ...textEvent({ id, senderId }),
        is_redacted: true,
        content: { type: "Redacted" },
    };
}

interface RoomVisitHarnessProps {
    clientId?: string;
    roomId: string;
    items: TimelineItemData[];
    events: TimelineEventData[];
    showStateEvents?: boolean;
    isWindowFocused?: boolean;
    markReadAllowed?: boolean;
    isViewingHistory?: boolean;
    settingsOverlayOpen?: boolean;
    onExposeSend?: (send: () => void) => void;
}

function RoomVisitHarness({
    clientId = "client-1",
    roomId,
    items,
    events,
    showStateEvents = true,
    isWindowFocused = true,
    markReadAllowed = true,
    isViewingHistory = false,
    settingsOverlayOpen = false,
    onExposeSend,
}: RoomVisitHarnessProps) {
    const { readMarker, dismissReadMarker } = useTimelineReadMarker({
        clientId,
        roomId,
        items,
        ready: true,
        isWindowFocused,
    });
    const receiptsEnabled = markReadAllowed;
    const {
        onVisibleFullyReadChange,
        flushPendingReadMarker,
        fullyReadTracker,
    } = useReadMarkerLeaveSync({
        canRecord: receiptsEnabled && !isViewingHistory && isWindowFocused && readMarker !== null,
        markReadAllowed,
        clientId,
        roomId,
        items,
        readMarker,
        showStateEvents,
    });
    const markReadProgress = useTimelineReadReceipts({
        enabled: receiptsEnabled && !isViewingHistory,
        scope: MAIN_SCOPE,
        generation: 1,
        publicReadReceipt: true,
        clientId,
        roomId,
        events,
        fullyReadTracker,
    });
    const handleSend = useCallback(() => {
        flushPendingReadMarker();
        dismissReadMarker();
    }, [dismissReadMarker, flushPendingReadMarker]);
    const sendRef = useRef(handleSend);
    useLayoutEffect(() => {
        sendRef.current = handleSend;
        onExposeSend?.(() => sendRef.current());
    }, [handleSend, onExposeSend]);

    const eventById = new Map(events.map((event) => [event.remote_event_id!, event]));

    return (
        <UserInfoPopoverProvider>
            <div data-settings-open={settingsOverlayOpen ? "true" : "false"}>
                <TimelinePanel
                    autoplayGifs={false}
                    canRedactOthers={false}
                    clientId={clientId}
                    collapseImagesByDefault={false}
                    emojiEntries={[]}
                    emoticonMap={new Map()}
                    eventById={eventById}
                    events={events}
                    fetchReplyDetails={vi.fn().mockResolvedValue(undefined)}
                    focusedEventId={null}
                    hitEnd={!isViewingHistory}
                    hitStart
                    isLiveTimeline={!isViewingHistory}
                    isViewingHistory={isViewingHistory}
                    items={items}
                    onBeginEdit={vi.fn()}
                    onJumpToPresent={vi.fn()}
                    onReadInteraction={receiptsEnabled && !isViewingHistory ? markReadProgress : undefined}
                    onRedact={vi.fn()}
                    onReply={vi.fn()}
                    onToggleReaction={vi.fn()}
                    onVisibleFullyReadChange={onVisibleFullyReadChange}
                    paginateBackward={vi.fn().mockResolvedValue(undefined)}
                    paginateForward={vi.fn().mockResolvedValue(undefined)}
                    presentationPending={false}
                    previewMedia={false}
                    previewUrls={false}
                    readMarker={readMarker}
                    roomId={roomId}
                    showStateEvents={showStateEvents}
                    unpaginateAroundScrollToken={vi.fn()}
                    viewKey={`${roomId}:live`}
                />
            </div>
        </UserInfoPopoverProvider>
    );
}

describe("advancePendingReadMarkerTarget", () => {
    it("advances past trailing hidden State events at the live tail when showStateEvents is false, without skipping un-shown Text events", () => {
        const old = textEvent({ id: "$old" });
        const msg1 = textEvent({ id: "$msg1" });
        const acl1 = stateAclEvent("$acl1");
        const acl2 = stateAclEvent("$acl2");
        const msg2 = textEvent({ id: "$msg2" });
        const marker = { item: READ_MARKER_ITEM, previousEventId: "$old", nextEventId: "$msg1" };

        expect(advancePendingReadMarkerTarget({
            items: [item(old), READ_MARKER_ITEM, item(msg1), item(acl1), item(acl2)],
            marker,
            visibleEventId: "$msg1",
            currentPendingEventId: null,
            showStateEvents: false,
        })).toBe("$acl2");

        expect(advancePendingReadMarkerTarget({
            items: [item(old), READ_MARKER_ITEM, item(msg1), item(acl1), item(msg2)],
            marker,
            visibleEventId: "$msg1",
            currentPendingEventId: null,
            showStateEvents: false,
        })).toBe("$msg1");
    });

    it("never records an event before readMarker.nextEventId and never regresses once advanced", () => {
        const old = textEvent({ id: "$old" });
        const unread1 = textEvent({ id: "$unread1" });
        const unread2 = textEvent({ id: "$unread2" });
        const items = [item(old), READ_MARKER_ITEM, item(unread1), item(unread2)];
        const marker = { item: READ_MARKER_ITEM, previousEventId: "$old", nextEventId: "$unread1" };

        expect(advancePendingReadMarkerTarget({
            items,
            marker,
            visibleEventId: "$old",
            currentPendingEventId: null,
        })).toBeNull();

        expect(advancePendingReadMarkerTarget({
            items,
            marker,
            visibleEventId: "$unread2",
            currentPendingEventId: null,
        })).toBe("$unread2");

        expect(advancePendingReadMarkerTarget({
            items,
            marker,
            visibleEventId: "$unread1",
            currentPendingEventId: "$unread2",
        })).toBe("$unread2");

        expect(advancePendingReadMarkerTarget({
            items,
            marker,
            visibleEventId: "$old",
            currentPendingEventId: "$unread2",
        })).toBe("$unread2");
    });
});

describe("useReadMarkerLeaveSync + TimelinePanel integration", () => {
    let container: HTMLDivElement;
    let root: Root;
    let hasFocus = true;
    let rowPositions: Map<string, number>;
    let frameCallbacks: Map<number, FrameRequestCallback>;

    beforeEach(() => {
        vi.useFakeTimers();
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
        hasFocus = true;
        rowPositions = new Map();
        frameCallbacks = new Map();
        let nextFrameId = 0;

        bridgeMocks.sendFullyReadMarker.mockReset().mockResolvedValue(undefined);
        bridgeMocks.sendTimelineReadReceipt.mockReset().mockResolvedValue(undefined);

        vi.spyOn(document, "hasFocus").mockImplementation(() => hasFocus);
        vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
            const id = ++nextFrameId;
            frameCallbacks.set(id, callback);
            return id;
        });
        vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
            frameCallbacks.delete(id);
        });
        vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
            if (this.classList.contains("mx_ScrollPanel")) {
                return new DOMRect(0, 0, 500, 300);
            }
            const id = this.dataset.timelineRemoteEventId;
            if (id && rowPositions.has(id)) {
                return new DOMRect(0, rowPositions.get(id)!, 500, 40);
            }
            return new DOMRect(0, 0, 500, 36);
        });

        useClientStore.setState({
            myProfile: {
                user_id: "@me:example.com",
                device_id: null,
                display_name: "Me",
                avatar_url: null,
                profile_status: null,
                profile_bio: null,
                username_style: null,
                username_style_state: "absent",
                banner_url: null,
                member_card_background: null,
                member_card_background_state: "absent",
            },
        });
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
        container.remove();
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    async function flushFrames(iterations = 5) {
        for (let i = 0; i < iterations; i += 1) {
            await act(async () => {
                await Promise.resolve();
                const pending = Array.from(frameCallbacks.values());
                frameCallbacks.clear();
                for (const cb of pending) cb(0);
                await vi.advanceTimersByTimeAsync(1);
            });
        }
    }

    it("reproduces trailing m.room.server_acl State events: stays silent passively and flushes final ACL event on room leave", async () => {
        const lastText = textEvent({ id: "$text", senderId: "@alice:example.com" });
        const acl1 = stateAclEvent("$acl1", "@admin:example.com");
        const acl2 = stateAclEvent("$acl2", "@admin:example.com");
        const events = [lastText, acl1, acl2];
        const items: TimelineItemData[] = [item(lastText), READ_MARKER_ITEM, item(acl1), item(acl2)];
        rowPositions.set("$text", 20);
        rowPositions.set("$acl1", 80);
        rowPositions.set("$acl2", 140);

        await act(async () => {
            root.render(
                <RoomVisitHarness
                    roomId="!bigtech:example.org"
                    events={events}
                    items={items}
                    showStateEvents
                />,
            );
        });
        await flushFrames();

        // Passive mount, sync arrival, focus change, and Settings overlay toggle send ZERO writes while viewing.
        await act(async () => {
            window.dispatchEvent(new Event("focus"));
        });
        await act(async () => {
            root.render(
                <RoomVisitHarness
                    roomId="!bigtech:example.org"
                    events={events}
                    items={items}
                    showStateEvents
                    settingsOverlayOpen
                />,
            );
        });
        await act(async () => {
            root.render(
                <RoomVisitHarness
                    roomId="!bigtech:example.org"
                    events={events}
                    items={items}
                    showStateEvents
                    settingsOverlayOpen={false}
                />,
            );
        });
        await flushFrames();

        expect(bridgeMocks.sendTimelineReadReceipt).not.toHaveBeenCalled();
        expect(bridgeMocks.sendFullyReadMarker).not.toHaveBeenCalled();
        expect(container.querySelector('[data-timeline-read-marker="true"]')).not.toBeNull();

        // Changing rooms (unmounting) flushes m.fully_read to the final m.room.server_acl event.
        await act(async () => {
            root.render(null);
        });

        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledWith("client-1", "!bigtech:example.org", "$acl2");
        expect(bridgeMocks.sendTimelineReadReceipt).not.toHaveBeenCalled();
    });

    it("does not double-send on leave when explicit interaction already sent the final marker, and advances if interaction only clicked an earlier event", async () => {
        const lastText = textEvent({ id: "$text", senderId: "@alice:example.com" });
        const acl1 = stateAclEvent("$acl1", "@admin:example.com");
        const acl2 = stateAclEvent("$acl2", "@admin:example.com");
        const events = [lastText, acl1, acl2];
        const items: TimelineItemData[] = [item(lastText), READ_MARKER_ITEM, item(acl1), item(acl2)];
        rowPositions.set("$text", 20);
        rowPositions.set("$acl1", 80);
        rowPositions.set("$acl2", 140);

        await act(async () => {
            root.render(<RoomVisitHarness roomId="!room-1:example.org" events={events} items={items} showStateEvents />);
        });
        await flushFrames();

        // Clicking $acl2 sends $acl2 immediately; leaving must NOT double-send.
        const acl2Row = container.querySelector<HTMLElement>('[data-timeline-remote-event-id="$acl2"]')!;
        await act(async () => {
            acl2Row.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true }));
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledWith("client-1", "!room-1:example.org", "$acl2");

        await act(async () => {
            root.render(<RoomVisitHarness roomId="!room-2:example.org" events={events} items={items} showStateEvents />);
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);

        // Now in !room-2: clicking $acl1 sends $acl1; leaving advances m.fully_read to $acl2!
        await flushFrames();
        const room2Acl1 = container.querySelector<HTMLElement>('[data-timeline-remote-event-id="$acl1"]')!;
        await act(async () => {
            room2Acl1.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true }));
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(2);
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenLastCalledWith("client-1", "!room-2:example.org", "$acl1");

        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(3);
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenLastCalledWith("client-1", "!room-2:example.org", "$acl2");
    });

    it("flushes m.fully_read on onMessageSent before dismissing the visual divider without double-sending on leave", async () => {
        const read = textEvent({ id: "$read" });
        const unread = textEvent({ id: "$unread" });
        const events = [read, unread];
        const items: TimelineItemData[] = [item(read), READ_MARKER_ITEM, item(unread)];
        rowPositions.set("$read", 20);
        rowPositions.set("$unread", 80);

        let triggerSend!: () => void;
        await act(async () => {
            root.render(
                <RoomVisitHarness
                    roomId="!send-room:example.org"
                    events={events}
                    items={items}
                    onExposeSend={(fn) => { triggerSend = fn; }}
                />,
            );
        });
        await flushFrames();

        expect(bridgeMocks.sendFullyReadMarker).not.toHaveBeenCalled();
        expect(container.querySelector('[data-timeline-read-marker="true"]')).not.toBeNull();

        await act(async () => {
            triggerSend();
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledWith("client-1", "!send-room:example.org", "$unread");
        expect(container.querySelector('[data-timeline-read-marker="true"]')).toBeNull();

        // Leaving later must not resend.
        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);
    });

    it("flushes the furthest viewed event even if the user later scrolls back above the divider", async () => {
        const old = textEvent({ id: "$old" });
        const unread = textEvent({ id: "$unread" });
        const events = [old, unread];
        const items: TimelineItemData[] = [item(old), READ_MARKER_ITEM, item(unread)];
        rowPositions.set("$old", 20);
        rowPositions.set("$unread", 80);

        await act(async () => {
            root.render(<RoomVisitHarness roomId="!scroll-back:example.org" events={events} items={items} />);
        });
        await flushFrames();

        // Scroll back up so only $old is in viewport [0..300] and $unread is below at y=600.
        rowPositions.set("$old", 20);
        rowPositions.set("$unread", 600);
        const scrollNode = container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
        await act(async () => {
            scrollNode.dispatchEvent(new Event("scroll"));
        });
        await flushFrames();

        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledWith("client-1", "!scroll-back:example.org", "$unread");
    });

    it("sends ZERO markers when leaving while scrolled above readMarker.nextEventId, unfocused, with mark_read disabled, in history mode, or with no readMarker", async () => {
        const old = textEvent({ id: "$old" });
        const unread = textEvent({ id: "$unread" });
        const events = [old, unread];
        const withMarker: TimelineItemData[] = [item(old), READ_MARKER_ITEM, item(unread)];
        const withoutMarker: TimelineItemData[] = [item(old), item(unread)];

        // 1. Scrolled strictly above readMarker.nextEventId ($unread at y=600 outside viewport [0..300]).
        rowPositions.set("$old", 20);
        rowPositions.set("$unread", 600);
        await act(async () => {
            root.render(<RoomVisitHarness roomId="!above:example.org" events={events} items={withMarker} />);
        });
        await flushFrames();
        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).not.toHaveBeenCalled();

        // 2. Unfocused window (both isWindowFocused=false and document.hasFocus()=false).
        rowPositions.set("$unread", 80);
        hasFocus = false;
        await act(async () => {
            root.render(<RoomVisitHarness roomId="!unfocused:example.org" events={events} items={withMarker} isWindowFocused={false} />);
        });
        await flushFrames();
        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).not.toHaveBeenCalled();

        hasFocus = true;
        // 3. mark_read disabled from start.
        await act(async () => {
            root.render(<RoomVisitHarness roomId="!no-mark-read:example.org" events={events} items={withMarker} markReadAllowed={false} />);
        });
        await flushFrames();
        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).not.toHaveBeenCalled();

        // 4. mark_read disabled mid-visit before leaving.
        await act(async () => {
            root.render(<RoomVisitHarness roomId="!toggled-off:example.org" events={events} items={withMarker} markReadAllowed />);
        });
        await flushFrames();
        await act(async () => {
            root.render(<RoomVisitHarness roomId="!toggled-off:example.org" events={events} items={withMarker} markReadAllowed={false} />);
        });
        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).not.toHaveBeenCalled();

        // 5. Viewing history.
        await act(async () => {
            root.render(<RoomVisitHarness roomId="!history:example.org" events={events} items={withMarker} isViewingHistory />);
        });
        await flushFrames();
        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).not.toHaveBeenCalled();

        // 6. No readMarker in room (T6 room-navigation silence).
        await act(async () => {
            root.render(<RoomVisitHarness roomId="!no-marker:example.org" events={events} items={withoutMarker} />);
        });
        await flushFrames();
        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).not.toHaveBeenCalled();
    });

    it("flushes trailing Redacted and own remote events after a ReadMarker on room leave", async () => {
        const old = textEvent({ id: "$old", senderId: "@alice:example.com" });
        const own = textEvent({ id: "$own", senderId: "@me:example.com" });
        const redacted = redactedEvent("$redacted", "@alice:example.com");
        rowPositions.set("$old", 20);
        rowPositions.set("$own", 80);
        rowPositions.set("$redacted", 140);

        await act(async () => {
            root.render(
                <RoomVisitHarness
                    roomId="!redacted-tail:example.org"
                    events={[old, own, redacted]}
                    items={[item(old), READ_MARKER_ITEM, item(own), item(redacted)]}
                />,
            );
        });
        await flushFrames();
        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledWith("client-1", "!redacted-tail:example.org", "$redacted");

        await act(async () => {
            root.render(
                <RoomVisitHarness
                    roomId="!own-tail:example.org"
                    events={[old, own]}
                    items={[item(old), READ_MARKER_ITEM, item(own)]}
                />,
            );
        });
        await flushFrames();
        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(2);
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenLastCalledWith("client-1", "!own-tail:example.org", "$own");
    });

    it("does not emit a backward marker on leave after an explicit click advances ahead and items later switch to history", async () => {
        const old = textEvent({ id: "$old", senderId: "@alice:example.com" });
        const unread1 = textEvent({ id: "$unread1", senderId: "@alice:example.com" });
        const unread2 = textEvent({ id: "$unread2", senderId: "@alice:example.com" });
        const ancient = textEvent({ id: "$ancient", senderId: "@alice:example.com" });
        const events = [old, unread1, unread2];
        const items: TimelineItemData[] = [item(old), READ_MARKER_ITEM, item(unread1), item(unread2)];
        rowPositions.set("$old", 20);
        rowPositions.set("$unread1", 80);
        rowPositions.set("$unread2", 600); // outside viewport initially so pendingMarker records $unread1

        await act(async () => {
            root.render(<RoomVisitHarness roomId="!monotonic-history:example.org" events={events} items={items} />);
        });
        await flushFrames();

        // Bring $unread2 into viewport and explicitly click it without waiting for viewport rAF.
        rowPositions.set("$unread2", 140);
        const row2 = container.querySelector<HTMLElement>('[data-timeline-remote-event-id="$unread2"]')!;
        await act(async () => {
            row2.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true }));
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenLastCalledWith("client-1", "!monotonic-history:example.org", "$unread2");

        // Switch timeline to a history window that no longer contains $unread1 or $unread2, then unmount.
        await act(async () => {
            root.render(
                <RoomVisitHarness
                    roomId="!monotonic-history:example.org"
                    events={[ancient]}
                    items={[item(ancient)]}
                    isViewingHistory
                />,
            );
        });
        await act(async () => {
            root.render(null);
        });

        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);
    });

    it("retries a rejected onMessageSent fully-read flush when later leaving the room", async () => {
        const read = textEvent({ id: "$read" });
        const unread = textEvent({ id: "$unread" });
        const events = [read, unread];
        const items: TimelineItemData[] = [item(read), READ_MARKER_ITEM, item(unread)];
        rowPositions.set("$read", 20);
        rowPositions.set("$unread", 80);
        bridgeMocks.sendFullyReadMarker.mockRejectedValueOnce(new Error("transient network error"));

        let triggerSend!: () => void;
        await act(async () => {
            root.render(
                <RoomVisitHarness
                    roomId="!send-retry:example.org"
                    events={events}
                    items={items}
                    onExposeSend={(fn) => { triggerSend = fn; }}
                />,
            );
        });
        await flushFrames();

        await act(async () => {
            triggerSend();
            await Promise.resolve();
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);
        expect(container.querySelector('[data-timeline-read-marker="true"]')).toBeNull();

        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(2);
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenLastCalledWith("client-1", "!send-retry:example.org", "$unread");
    });

    it("suppresses backward re-recording when scrolling up after an explicit click and switching to history, and retries an in-flight click rejection after history switch", async () => {
        const old = textEvent({ id: "$old", senderId: "@alice:example.com" });
        const unread1 = textEvent({ id: "$unread1", senderId: "@alice:example.com" });
        const unread2 = textEvent({ id: "$unread2", senderId: "@alice:example.com" });
        const ancient = textEvent({ id: "$ancient", senderId: "@alice:example.com" });
        const events = [old, unread1, unread2];
        const items: TimelineItemData[] = [item(old), READ_MARKER_ITEM, item(unread1), item(unread2)];
        rowPositions.set("$old", 20);
        rowPositions.set("$unread1", 80);
        rowPositions.set("$unread2", 140);

        await act(async () => {
            root.render(<RoomVisitHarness roomId="!a2-scroll-up:example.org" events={events} items={items} />);
        });
        await flushFrames();

        const row2 = container.querySelector<HTMLElement>('[data-timeline-remote-event-id="$unread2"]')!;
        await act(async () => {
            row2.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true }));
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);

        // Scroll up so only $unread1 is visible, trigger scroll measurement, then switch to history and leave.
        rowPositions.set("$unread2", 600);
        const scrollNode = container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
        await act(async () => {
            scrollNode.dispatchEvent(new Event("scroll"));
        });
        await flushFrames();
        await act(async () => {
            root.render(<RoomVisitHarness roomId="!a2-scroll-up:example.org" events={[ancient]} items={[item(ancient)]} isViewingHistory />);
        });
        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(1);

        // In-flight click rejection arriving after switching to history still retries $unread2 on leave.
        let rejectClick!: (err: Error) => void;
        bridgeMocks.sendFullyReadMarker.mockImplementationOnce(() => new Promise<void>((_, reject) => {
            rejectClick = reject;
        }));
        rowPositions.set("$unread2", 140);
        await act(async () => {
            root.render(<RoomVisitHarness roomId="!a3b-inflight:example.org" events={events} items={items} />);
        });
        await flushFrames();
        const row2Again = container.querySelector<HTMLElement>('[data-timeline-remote-event-id="$unread2"]')!;
        await act(async () => {
            row2Again.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true }));
        });
        await act(async () => {
            root.render(<RoomVisitHarness roomId="!a3b-inflight:example.org" events={[ancient]} items={[item(ancient)]} isViewingHistory />);
        });
        await act(async () => {
            rejectClick(new Error("late failure"));
            await Promise.resolve();
        });
        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(3);
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenLastCalledWith("client-1", "!a3b-inflight:example.org", "$unread2");
    });

    it("retries a rejected onMessageSent fully-read marker when leaving the room", async () => {
        const read = textEvent({ id: "$read" });
        const unread = textEvent({ id: "$unread" });
        const events = [read, unread];
        const items: TimelineItemData[] = [item(read), READ_MARKER_ITEM, item(unread)];
        rowPositions.set("$read", 20);
        rowPositions.set("$unread", 80);

        let rejectSend!: (err: Error) => void;
        bridgeMocks.sendFullyReadMarker.mockImplementationOnce(() => new Promise<void>((_, reject) => {
            rejectSend = reject;
        }));

        let triggerSend!: () => void;
        await act(async () => {
            root.render(
                <RoomVisitHarness
                    roomId="!c3-refresh:example.org"
                    events={events}
                    items={items}
                    onExposeSend={(fn) => { triggerSend = fn; }}
                />,
            );
        });
        await flushFrames();

        await act(async () => {
            triggerSend();
        });
        await act(async () => {
            rejectSend(new Error("transient failure"));
            await Promise.resolve();
        });
        await act(async () => {
            root.render(null);
        });
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenCalledTimes(2);
        expect(bridgeMocks.sendFullyReadMarker).toHaveBeenLastCalledWith("client-1", "!c3-refresh:example.org", "$unread");
    });
});
