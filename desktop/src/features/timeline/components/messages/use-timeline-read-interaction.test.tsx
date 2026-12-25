// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import { useClientStore } from "@/stores/client-store";
import type { TimelineEventData } from "@/core/types";
import { MessagePanel } from "./message-panel";
import { item, textEvent } from "./message-panel-test-utils";
import { sharedProps } from "./event-tile-test-harness";
import type { ScrollPanel } from "./scroll-panel";
import { useTimelineReadInteraction } from "./use-timeline-read-interaction";
import type { TimelineReadProgressTargets } from "./use-timeline-viewport-state";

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

function encryptedEvent(id: string, senderId = "@bob:example.com"): TimelineEventData {
    return {
        ...textEvent({ id, senderId }),
        content: {
            type: "Encrypted",
            reason: "Unable to decrypt",
            cause: "missing_room_key",
        },
    };
}

describe("useTimelineReadInteraction", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        container = document.createElement("div");
        document.body.appendChild(container);
        root = createRoot(container);
        vi.spyOn(document, "hasFocus").mockReturnValue(true);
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
    });

    function mountHarness({
        events,
        report,
        showStateEvents = true,
        threadRootId,
        confirmedThreadReadIds,
    }: {
        events: TimelineEventData[];
        report: (targets: TimelineReadProgressTargets) => void;
        showStateEvents?: boolean;
        threadRootId?: string;
        confirmedThreadReadIds?: ReadonlySet<string>;
    }) {
        const eventById = new Map(events.map((event) => [event.remote_event_id!, event]));
        const items = events.map(item);

        function Harness() {
            const scrollNodeRef = useRef<HTMLDivElement | null>(null);
            const scrollPanelRef = useRef<ScrollPanel | null>({
                getScrollNode: () => scrollNodeRef.current,
            } as ScrollPanel);
            const { interactionProps } = useTimelineReadInteraction({
                report,
                scrollPanelRef,
                viewKey: "view-1",
                eventById,
                threadRootId,
                confirmedThreadReadIds,
            });

            return (
                <UserInfoPopoverProvider>
                    <div {...interactionProps}>
                        <div ref={scrollNodeRef} className="mx_ScrollPanel">
                            <ol className="mx_RoomView_MessageList">
                                <MessagePanel
                                    eventById={eventById}
                                    highlightedEventId={null}
                                    hitStart
                                    items={items}
                                    pickerEventId={null}
                                    sharedProps={sharedProps({ showStateEvents, threadRootId })}
                                    showStateEvents={showStateEvents}
                                />
                            </ol>
                        </div>
                    </div>
                </UserInfoPopoverProvider>
            );
        }

        act(() => {
            root.render(<Harness />);
        });

        const scrollNode = container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
        scrollNode.getBoundingClientRect = () => new DOMRect(0, 0, 500, 500);
        const list = scrollNode.querySelector<HTMLElement>(".mx_RoomView_MessageList")!;
        Array.from(list.children).forEach((child, index) => {
            (child as HTMLElement).getBoundingClientRect = () => new DOMRect(0, index * 40, 500, 36);
        });
        return scrollNode;
    }

    it("advances fullyReadEventId to trailing State events while keeping blank clicks silent", async () => {
        vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
            cb(0);
            return 1;
        });
        const report = vi.fn();
        const text = textEvent({ id: "$text", senderId: "@alice:example.com" });
        const acl1 = stateAclEvent("$acl1", "@me:example.com");
        const acl2 = stateAclEvent("$acl2", "@me:example.com");
        const scrollNode = mountHarness({ events: [text, acl1, acl2], report, showStateEvents: true });

        // Blank-space pointer clicks remain completely silent.
        await act(async () => {
            scrollNode.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true }));
        });
        expect(report).not.toHaveBeenCalled();

        // Wheel scroll advances fullyReadEventId to trailing own State event $acl2 while keeping readReceiptEventId at $text.
        await act(async () => {
            scrollNode.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true }));
        });
        expect(report).toHaveBeenLastCalledWith({
            fullyReadEventId: "$acl2",
            readReceiptEventId: "$text",
        });

        // Clicking $acl2 directly yields fullyReadEventId: "$acl2" and readReceiptEventId: null (own event).
        const acl2Row = scrollNode.querySelector<HTMLElement>('[data-timeline-remote-event-id="$acl2"]')!;
        await act(async () => {
            acl2Row.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true }));
        });
        expect(report).toHaveBeenLastCalledWith({
            fullyReadEventId: "$acl2",
            readReceiptEventId: null,
        });
    });

    it("accepts trailing Redacted and own main events for fullyReadEventId while skipping Encrypted UTD events and keeping readReceiptEventId strict", async () => {
        vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
            cb(0);
            return 1;
        });
        const report = vi.fn();
        const other = textEvent({ id: "$other", senderId: "@alice:example.com" });
        const own = textEvent({ id: "$own", senderId: "@me:example.com" });
        const encrypted = encryptedEvent("$encrypted", "@alice:example.com");
        const redacted = redactedEvent("$redacted", "@alice:example.com");
        const scrollNode = mountHarness({ events: [other, own, encrypted, redacted], report });

        await act(async () => {
            scrollNode.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true }));
        });
        expect(report).toHaveBeenLastCalledWith({
            fullyReadEventId: "$redacted",
            readReceiptEventId: "$other",
        });

        for (const id of ["$own", "$redacted"]) {
            const tile = scrollNode.querySelector<HTMLElement>(`[data-timeline-remote-event-id="${id}"]`)!;
            await act(async () => {
                tile.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true }));
            });
            expect(report).toHaveBeenLastCalledWith({
                fullyReadEventId: id,
                readReceiptEventId: null,
            });
        }

        const encryptedTile = scrollNode.querySelector<HTMLElement>('[data-timeline-remote-event-id="$encrypted"]')!;
        await act(async () => {
            encryptedTile.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true }));
        });
        expect(report).toHaveBeenLastCalledWith({
            fullyReadEventId: null,
            readReceiptEventId: null,
        });
    });

    it("never produces a fullyReadEventId inside a thread pane", async () => {
        vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
            cb(0);
            return 1;
        });
        const report = vi.fn();
        const rootEvent = textEvent({ id: "$root", senderId: "@alice:example.com" });
        const reply = { ...textEvent({ id: "$reply", senderId: "@bob:example.com" }), thread_root_event_id: "$root" };
        const scrollNode = mountHarness({
            events: [rootEvent, reply],
            report,
            threadRootId: "$root",
            confirmedThreadReadIds: new Set(["$root", "$reply"]),
        });

        await act(async () => {
            scrollNode.dispatchEvent(new WheelEvent("wheel", { deltaY: 40, bubbles: true }));
        });
        expect(report).toHaveBeenLastCalledWith({
            fullyReadEventId: null,
            readReceiptEventId: "$reply",
        });

        const replyRow = scrollNode.querySelector<HTMLElement>('[data-timeline-remote-event-id="$reply"]')!;
        await act(async () => {
            replyRow.dispatchEvent(new PointerEvent("pointerup", { button: 0, bubbles: true }));
        });
        expect(report).toHaveBeenLastCalledWith({
            fullyReadEventId: null,
            readReceiptEventId: "$reply",
        });
    });
});
