// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import { TimelinePanel, type TimelinePanelProps } from "./timeline-panel";
import { item, textEvent } from "./message-panel-test-utils";

interface PanelFixture {
    container: HTMLDivElement;
    root: Root;
}

function createFixture(): PanelFixture {
    const container = document.createElement("div");
    document.body.appendChild(container);
    return { container, root: createRoot(container) };
}

function panelProps(overrides: Partial<TimelinePanelProps> = {}): TimelinePanelProps {
    const event = textEvent({ id: "$event" });
    return {
        autoplayGifs: false,
        canRedactOthers: false,
        clientId: "client-1",
        collapseImagesByDefault: false,
        emojiEntries: [],
        emoticonMap: new Map(),
        eventById: new Map([[event.remote_event_id!, event]]),
        events: [event],
        fetchReplyDetails: vi.fn().mockResolvedValue(undefined),
        focusedEventId: null,
        hitEnd: true,
        hitStart: true,
        isLiveTimeline: true,
        presentationPending: false,
        isViewingHistory: false,
        items: [item(event)],
        readMarker: null,
        onBeginEdit: vi.fn(),
        onJumpToPresent: vi.fn(),
        onRedact: vi.fn(),
        onReply: vi.fn(),
        onToggleReaction: vi.fn(),
        paginateBackward: vi.fn().mockResolvedValue(undefined),
        paginateForward: vi.fn().mockResolvedValue(undefined),
        previewMedia: false,
        previewUrls: false,
        roomId: "!room:example.com",
        showStateEvents: false,
        unpaginateAroundScrollToken: vi.fn(),
        viewKey: "view-1",
        ...overrides,
    };
}

async function waitForSettled(container: HTMLElement): Promise<void> {
    for (let attempt = 0; attempt < 10; attempt += 1) {
        if (container.querySelector('[data-timeline-presentation-settled="true"]')) return;
        await act(async () => {
            await new Promise((resolve) => window.requestAnimationFrame(() => window.setTimeout(resolve, 10)));
        });
    }
    expect(container.querySelector('[data-timeline-presentation-settled="true"]')).toBeTruthy();
}

describe("TimelinePanel sticky predecessor banner", () => {
    let fixture: PanelFixture | undefined;

    afterEach(async () => {
        if (fixture) {
            await act(async () => fixture!.root.unmount());
            fixture.container.remove();
            fixture = undefined;
        }
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });

    it("renders Beginning of timeline with no predecessor banner when the room has no predecessor", async () => {
        fixture = createFixture();
        const event = textEvent({ id: "$event" });
        await act(async () => {
            fixture!.root.render(
                <UserInfoPopoverProvider>
                    <TimelinePanel
                        {...panelProps({
                            items: [
                                { type: "TimelineStart", timeline_item_id: "start-1" },
                                item(event),
                            ],
                        })}
                    />
                </UserInfoPopoverProvider>,
            );
        });
        await waitForSettled(fixture.container);

        const marker = fixture.container.querySelector("[data-timeline-start]");
        expect(marker?.textContent).toBe("Beginning of timeline");
        expect(marker?.parentElement?.className).not.toContain("--timeline-predecessor-banner-height");
        expect(fixture.container.querySelector("[data-timeline-predecessor]")).toBeNull();
    });

    it("sticks the predecessor banner to the top when scrolled to Beginning of timeline and invokes onOpen", async () => {
        fixture = createFixture();
        const onOpen = vi.fn();
        const event = textEvent({ id: "$event" });
        await act(async () => {
            fixture!.root.render(
                <UserInfoPopoverProvider>
                    <TimelinePanel
                        {...panelProps({
                            items: [
                                { type: "TimelineStart", timeline_item_id: "start-1" },
                                item(event),
                            ],
                            predecessor: { onOpen },
                        })}
                    />
                </UserInfoPopoverProvider>,
            );
        });
        await waitForSettled(fixture.container);

        const marker = fixture.container.querySelector("[data-timeline-start]");
        expect(marker?.textContent).toBe("Beginning of timeline");
        expect(marker?.parentElement?.className).toContain("--timeline-predecessor-banner-height");

        const banner = fixture.container.querySelector<HTMLElement>("[data-timeline-predecessor]")!;
        expect(banner.dataset.visible).toBe("true");
        expect(banner.hasAttribute("inert")).toBe(false);
        expect(banner.textContent).toContain("This room continues an older room");
        expect(banner.firstElementChild?.className).toContain("translate-y-0");
        expect(banner.firstElementChild?.className.split(/\s+/)).not.toContain("border-b");
        expect(banner.querySelector<HTMLElement>('[data-slot="status-panel"]')?.className.split(/\s+/)).toContain("border-b");

        const button = banner.querySelector("button")!;
        expect(button.textContent).toBe("View previous room");
        await act(async () => button.click());
        expect(onOpen).toHaveBeenCalledOnce();
    });

    it("rolls up when Beginning of timeline scrolls out of view and rolls down when it returns", async () => {
        fixture = createFixture();
        const event = textEvent({ id: "$event" });
        await act(async () => {
            fixture!.root.render(
                <UserInfoPopoverProvider>
                    <TimelinePanel
                        {...panelProps({
                            items: [
                                { type: "TimelineStart", timeline_item_id: "start-1" },
                                item(event),
                            ],
                            predecessor: { onOpen: vi.fn() },
                        })}
                    />
                </UserInfoPopoverProvider>,
            );
        });
        await waitForSettled(fixture.container);

        const scrollNode = fixture.container.querySelector<HTMLElement>(".mx_ScrollPanel")!;
        const marker = fixture.container.querySelector<HTMLElement>("[data-timeline-start]")!;
        const banner = fixture.container.querySelector<HTMLElement>("[data-timeline-predecessor]")!;

        scrollNode.getBoundingClientRect = () => new DOMRect(0, 0, 500, 400);
        marker.getBoundingClientRect = () => new DOMRect(0, 36 - scrollNode.scrollTop, 500, 32);

        // Scrolled all the way up: marker is in view (36..68), banner rolled down.
        await act(async () => {
            scrollNode.scrollTop = 0;
            scrollNode.dispatchEvent(new Event("scroll"));
        });
        expect(banner.dataset.visible).toBe("true");
        expect(banner.firstElementChild?.className).toContain("translate-y-0");
        expect(banner.hasAttribute("inert")).toBe(false);

        // Scroll Beginning of timeline out of view (bottom = 68 - 100 = -32 <= 0): banner rolls up.
        await act(async () => {
            scrollNode.scrollTop = 100;
            scrollNode.dispatchEvent(new Event("scroll"));
        });
        expect(banner.dataset.visible).toBe("false");
        expect(banner.firstElementChild?.className).toContain("-translate-y-full");
        expect(banner.hasAttribute("inert")).toBe(true);
        expect(banner.getAttribute("aria-hidden")).toBe("true");

        // Scroll Beginning of timeline back into view (bottom = 68 - 20 = 48 > 0): banner rolls down again.
        await act(async () => {
            scrollNode.scrollTop = 20;
            scrollNode.dispatchEvent(new Event("scroll"));
        });
        expect(banner.dataset.visible).toBe("true");
        expect(banner.firstElementChild?.className).toContain("translate-y-0");
        expect(banner.hasAttribute("inert")).toBe(false);
    });

    it("reacts to IntersectionObserver visibility updates for Beginning of timeline", async () => {
        let observerCallback: IntersectionObserverCallback | null = null;
        let observedTarget: Element | null = null;
        vi.stubGlobal("IntersectionObserver", class {
            constructor(callback: IntersectionObserverCallback) {
                observerCallback = callback;
            }
            observe(target: Element) {
                observedTarget = target;
            }
            unobserve() {}
            disconnect() {}
        });

        fixture = createFixture();
        const event = textEvent({ id: "$event" });
        await act(async () => {
            fixture!.root.render(
                <UserInfoPopoverProvider>
                    <TimelinePanel
                        {...panelProps({
                            items: [
                                { type: "TimelineStart", timeline_item_id: "start-1" },
                                item(event),
                            ],
                            predecessor: { onOpen: vi.fn() },
                        })}
                    />
                </UserInfoPopoverProvider>,
            );
        });
        await waitForSettled(fixture.container);

        const marker = fixture.container.querySelector("[data-timeline-start]")!;
        const banner = fixture.container.querySelector<HTMLElement>("[data-timeline-predecessor]")!;
        expect(observedTarget).toBe(marker);
        expect(banner.dataset.visible).toBe("true");

        await act(async () => {
            observerCallback?.(
                [{ target: marker, isIntersecting: false, intersectionRatio: 0 } as IntersectionObserverEntry],
                {} as IntersectionObserver,
            );
        });
        expect(banner.dataset.visible).toBe("false");
        expect(banner.firstElementChild?.className).toContain("-translate-y-full");

        await act(async () => {
            observerCallback?.(
                [{ target: marker, isIntersecting: true, intersectionRatio: 1 } as IntersectionObserverEntry],
                {} as IntersectionObserver,
            );
        });
        expect(banner.dataset.visible).toBe("true");
        expect(banner.firstElementChild?.className).toContain("translate-y-0");
    });

    it("shows the banner when hitStart is true without an SDK TimelineStart item", async () => {
        fixture = createFixture();
        const onOpen = vi.fn();
        await act(async () => {
            fixture!.root.render(
                <UserInfoPopoverProvider>
                    <TimelinePanel
                        {...panelProps({
                            hitStart: true,
                            isLiveTimeline: false,
                            isViewingHistory: true,
                            predecessor: { onOpen },
                        })}
                    />
                </UserInfoPopoverProvider>,
            );
        });
        await waitForSettled(fixture.container);

        expect(fixture.container.querySelectorAll("[data-timeline-start]")).toHaveLength(1);
        const banner = fixture.container.querySelector<HTMLElement>("[data-timeline-predecessor]")!;
        expect(banner.dataset.visible).toBe("true");
        await act(async () => banner.querySelector("button")?.click());
        expect(onOpen).toHaveBeenCalledOnce();
    });

    it("renders an unavailable note with no button when the predecessor cannot be opened", async () => {
        fixture = createFixture();
        await act(async () => {
            fixture!.root.render(
                <UserInfoPopoverProvider>
                    <TimelinePanel
                        {...panelProps({
                            hitStart: true,
                            predecessor: { onOpen: null },
                        })}
                    />
                </UserInfoPopoverProvider>,
            );
        });
        await waitForSettled(fixture.container);

        const banner = fixture.container.querySelector<HTMLElement>("[data-timeline-predecessor]")!;
        expect(banner.dataset.visible).toBe("true");
        expect(banner.textContent).toContain("This room continues an older room");
        expect(banner.textContent).toContain("Previous room is unavailable on this account.");
        expect(banner.querySelector("button")).toBeNull();
    });

    it("keeps the banner rolled up before reaching the start of the timeline", async () => {
        fixture = createFixture();
        await act(async () => {
            fixture!.root.render(
                <UserInfoPopoverProvider>
                    <TimelinePanel
                        {...panelProps({
                            hitStart: false,
                            predecessor: { onOpen: vi.fn() },
                        })}
                    />
                </UserInfoPopoverProvider>,
            );
        });
        await waitForSettled(fixture.container);

        expect(fixture.container.querySelector("[data-timeline-start]")).toBeNull();
        const banner = fixture.container.querySelector<HTMLElement>("[data-timeline-predecessor]")!;
        expect(banner.dataset.visible).toBe("false");
        expect(banner.firstElementChild?.className).toContain("-translate-y-full");
        expect(banner.hasAttribute("inert")).toBe(true);
    });
});
