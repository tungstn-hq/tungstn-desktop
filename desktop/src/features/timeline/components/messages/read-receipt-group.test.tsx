// @vitest-environment happy-dom

import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimelineEventReadReceiptsPage, TimelineReadReceiptEntry } from "@/core/types";
import { useClientStore } from "@/stores/client-store";
import { useIgnoredUsersStore } from "@/stores/ignored-users-store";
import {
  makeTimelineView,
  useTimelineReadReceiptsStore,
} from "../../state/timeline-read-receipts-store";
import { useReadReceiptPopoverStore } from "../../state/read-receipt-popover-store";

const mocks = vi.hoisted(() => ({
  getEventReadReceipts: vi.fn(),
  openUserInfoPopover: vi.fn(),
  tooltipOpenValues: [] as Array<boolean | undefined>,
}));

vi.mock("@/core/bridge/rooms", () => ({
  getEventReadReceipts: (...args: unknown[]) => mocks.getEventReadReceipts(...args),
}));

vi.mock("@/features/user-info-popover", () => ({
  useUserInfoPopover: () => ({ open: mocks.openUserInfoPopover }),
}));

vi.mock("@/components/ui/tooltip", () => ({
  SimpleTooltip: ({
    children,
    content,
    delayDuration,
    open,
  }: {
    children: ReactNode;
    content: string;
    delayDuration?: number;
    open?: boolean;
  }) => {
    mocks.tooltipOpenValues.push(open);
    return createElement(
      "span",
      {
        "data-mock-tooltip-content": content,
        "data-mock-tooltip-delay": delayDuration !== undefined ? String(delayDuration) : undefined,
        "data-mock-tooltip-open": open !== undefined ? String(open) : undefined,
      },
      children,
    );
  },
}));

vi.mock("virtua", () => ({
  VList: <T,>({
    data,
    children,
  }: {
    data: T[];
    children: (item: T, index: number) => ReactNode;
  }) => createElement("div", { "data-mock-vlist": "true" }, data.map((item, idx) => children(item, idx))),
}));

import { ReadReceiptGroup, type ReadReceiptGroupProps } from "./read-receipt-group";
import { ReadReceiptPopoverHost } from "./read-receipt-popover-host";

function reader(
  userId: string,
  displayName?: string | null,
  timestampMs?: number | null,
  avatarUrl?: string | null,
): TimelineReadReceiptEntry {
  return {
    userId,
    displayName: displayName === undefined ? userId.slice(1).split(":")[0] : displayName,
    timestampMs: timestampMs === undefined ? 1_700_000_000_000 : timestampMs,
    avatarUrl: avatarUrl ?? null,
  };
}

describe("ReadReceiptGroup", () => {
  let container: HTMLDivElement;
  let root: Root;

  const clientId = "client-1";
  const roomId = "!room:example.org";
  const eventId = "$msg-1";
  const roomView = makeTimelineView(clientId, roomId);

  function renderGroup(overrides: Partial<ReadReceiptGroupProps> = {}) {
    root.render(
      createElement(
        "div",
        null,
        createElement(ReadReceiptGroup, {
          clientId,
          roomId,
          remoteEventId: eventId,
          senderId: "@sender:example.org",
          ...overrides,
        }),
        createElement(ReadReceiptPopoverHost, {
          clientId: overrides.clientId ?? clientId,
          roomId: overrides.roomId ?? roomId,
          threadRootId: overrides.threadRootId,
          showReadReceipts: overrides.showReadReceipts ?? true,
        }),
      ),
    );
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1_700_000_120_000)); // 2 minutes after 1_700_000_000_000
    mocks.getEventReadReceipts.mockReset();
    mocks.openUserInfoPopover.mockReset();
    mocks.tooltipOpenValues.length = 0;
    useReadReceiptPopoverStore.getState().close();
    useTimelineReadReceiptsStore.getState().clearAll();
    useIgnoredUsersStore.getState().reset();
    useClientStore.setState({
      activeClientId: clientId,
      myProfile: {
        user_id: "@self:example.org",
        device_id: "DEV",
        display_name: "Self",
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

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    useReadReceiptPopoverStore.getState().close();
    useTimelineReadReceiptsStore.getState().clearAll();
    useIgnoredUsersStore.getState().reset();
    useClientStore.setState({ activeClientId: null, myProfile: null });
    vi.useRealTimers();
  });

  it("renders 1:1 DM 'Seen' motif for a single reader with tooltip summary and delayDuration 300", async () => {
    useTimelineReadReceiptsStore.getState().seedView(roomView, 1, {
      [eventId]: {
        readers: [reader("@alice:example.org", "Alice", 1_700_000_000_000)],
        totalCount: 1,
      },
    });

    await act(async () => {
      renderGroup({ isDirectRoom: true });
    });

    const trigger = container.querySelector<HTMLButtonElement>("[data-read-receipt-trigger]");
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute("aria-haspopup")).toBe("dialog");
    expect(trigger?.getAttribute("aria-label")).toBe("Read by Alice");
    expect(container.querySelector("[data-read-receipt-dm-seen]")).not.toBeNull();
    expect(trigger?.textContent).toContain("Seen");
    expect(container.querySelectorAll('[data-slot="avatar"]')).toHaveLength(1);

    const tooltip = container.querySelector<HTMLElement>("[data-mock-tooltip-content]");
    expect(tooltip?.dataset.mockTooltipDelay).toBe("300");
    expect(tooltip?.dataset.mockTooltipContent).toContain("Seen by \u2068Alice\u2069");
    expect(tooltip?.dataset.mockTooltipContent).toContain("·");
    expect(tooltip?.dataset.mockTooltipOpen).toBe("false");
  });

  it("renders avatar-only (no 'Seen' label) for 1:1 DM threads inside ThreadPane", async () => {
    const threadRootId = "$root";
    const threadView = makeTimelineView(clientId, roomId, threadRootId);
    useTimelineReadReceiptsStore.getState().seedView(threadView, 1, {
      [eventId]: {
        readers: [reader("@alice:example.org", "Alice", 1_700_000_000_000)],
        totalCount: 1,
      },
    });

    await act(async () => {
      renderGroup({ isDirectRoom: true, threadRootId });
    });

    expect(container.querySelector("[data-read-receipt-dm-seen]")).toBeNull();
    expect(container.querySelector("[data-read-receipt-avatars]")).not.toBeNull();
    expect(container.querySelectorAll('[data-slot="avatar"]')).toHaveLength(1);
    expect(container.querySelector("[data-read-receipt-trigger]")?.textContent).not.toContain("Seen");
  });

  it("scopes selfUserId filtering to activeClientId matching clientId", async () => {
    useClientStore.setState({ activeClientId: "other-client" });
    useTimelineReadReceiptsStore.getState().seedView(roomView, 1, {
      [eventId]: {
        readers: [reader("@self:example.org", "Self")],
        totalCount: 1,
      },
    });

    await act(async () => {
      renderGroup();
    });

    expect(
      container.querySelector("[data-read-receipt-trigger]")?.getAttribute("aria-label"),
    ).toBe("Read by Self");
  });

  it("caps main timeline group avatars at 4 + overflow pill and ThreadPane at 2 + overflow pill", async () => {
    const readers = [
      reader("@u1:example.org", "Alice"),
      reader("@u2:example.org", "Bob"),
      reader("@u3:example.org", "Carol"),
      reader("@u4:example.org", "Dave"),
      reader("@u5:example.org", "Eve"),
      reader("@u6:example.org", "Frank"),
    ];
    useTimelineReadReceiptsStore.getState().seedView(roomView, 2, {
      [eventId]: { readers, totalCount: 6 },
    });

    await act(async () => {
      renderGroup({ isDirectRoom: false });
    });

    expect(container.querySelector("[data-read-receipt-dm-seen]")).toBeNull();
    expect(container.querySelectorAll('[data-slot="avatar"]')).toHaveLength(4);
    expect(container.querySelector("[data-read-receipt-overflow]")?.textContent).toBe("+2");
    expect(
      container.querySelector("[data-read-receipt-trigger]")?.getAttribute("aria-label"),
    ).toBe("Read by Alice, Bob, and 4 others");

    const threadRootId = "$root";
    const threadView = makeTimelineView(clientId, roomId, threadRootId);
    useTimelineReadReceiptsStore.getState().seedView(threadView, 3, {
      [eventId]: { readers, totalCount: 6 },
    });

    await act(async () => {
      renderGroup({ isDirectRoom: false, threadRootId });
    });

    expect(container.querySelectorAll('[data-slot="avatar"]')).toHaveLength(2);
    expect(container.querySelector("[data-read-receipt-overflow]")?.textContent).toBe("+4");
  });

  it("defensively filters selfUserId, event sender, and live ignoredUserIds while adjusting count", async () => {
    useTimelineReadReceiptsStore.getState().seedView(roomView, 1, {
      [eventId]: {
        readers: [
          reader("@self:example.org", "Self"),
          reader("@sender:example.org", "Sender"),
          reader("@alice:example.org", "Alice"),
          reader("@bob:example.org", "Bob"),
        ],
        totalCount: 4,
      },
    });

    await act(async () => {
      renderGroup();
    });

    expect(container.querySelectorAll('[data-slot="avatar"]')).toHaveLength(2);
    expect(
      container.querySelector("[data-read-receipt-trigger]")?.getAttribute("aria-label"),
    ).toBe("Read by Alice and Bob");

    // Live ignore @alice -> immediately updates to 1 reader ("Read by Bob").
    await act(async () => {
      useIgnoredUsersStore.setState({
        byClientId: {
          [clientId]: {
            client_id: clientId,
            users: [{ client_id: clientId, user_id: "@alice:example.org", display_name: "Alice", avatar_url: null }],
          },
        },
      });
    });

    expect(container.querySelectorAll('[data-slot="avatar"]')).toHaveLength(1);
    expect(
      container.querySelector("[data-read-receipt-trigger]")?.getAttribute("aria-label"),
    ).toBe("Read by Bob");

    // Live ignore @bob too -> 0 eligible readers -> renders null.
    await act(async () => {
      useIgnoredUsersStore.setState({
        byClientId: {
          [clientId]: {
            client_id: clientId,
            users: [
              { client_id: clientId, user_id: "@alice:example.org", display_name: "Alice", avatar_url: null },
              { client_id: clientId, user_id: "@bob:example.org", display_name: "Bob", avatar_url: null },
            ],
          },
        },
      });
    });

    expect(container.querySelector("[data-read-receipt-trigger]")).toBeNull();
  });

  it("hides receipts when display preference is OFF or when suppressed (synthetic detached thread root)", async () => {
    useTimelineReadReceiptsStore.getState().seedView(roomView, 1, {
      [eventId]: {
        readers: [reader("@alice:example.org", "Alice")],
        totalCount: 1,
      },
    });

    await act(async () => {
      renderGroup({ showReadReceipts: false });
    });
    expect(container.querySelector("[data-read-receipt-trigger]")).toBeNull();

    await act(async () => {
      renderGroup({ showReadReceipts: true, suppressed: true });
    });
    expect(container.querySelector("[data-read-receipt-trigger]")).toBeNull();

    await act(async () => {
      renderGroup({ showReadReceipts: true, suppressed: false });
    });
    expect(container.querySelector("[data-read-receipt-trigger]")).not.toBeNull();
  });

  it("handles missing timestampMs cleanly and wraps display names in <bdi> without HTML injection", async () => {
    const hostileName = "<img src=x onerror=alert(1)> \u202Espoof";
    useTimelineReadReceiptsStore.getState().seedView(roomView, 1, {
      [eventId]: {
        readers: [reader("@evil:example.org", hostileName, null)],
        totalCount: 1,
      },
    });

    await act(async () => {
      renderGroup();
    });

    const tooltip = container.querySelector<HTMLElement>("[data-mock-tooltip-content]");
    expect(tooltip?.dataset.mockTooltipContent).toBe(`Seen by \u2068${hostileName}\u2069`);

    const trigger = container.querySelector<HTMLButtonElement>("[data-read-receipt-trigger]")!;
    await act(async () => {
      trigger.click();
    });

    const popover = document.body.querySelector("[data-read-receipt-popover]");
    expect(popover).not.toBeNull();
    const bdi = popover?.querySelector("bdi");
    expect(bdi?.textContent).toBe(hostileName);
    expect(popover?.querySelector("img")).toBeNull();
    expect(popover?.querySelector("time")).toBeNull();
    expect(popover?.textContent).toContain("@evil:example.org");

    const row = popover!.querySelector<HTMLButtonElement>('[data-read-receipt-row="@evil:example.org"]');
    expect(row).not.toBeNull();
    await act(async () => {
      row!.click();
    });
    expect(mocks.openUserInfoPopover).toHaveBeenCalledTimes(1);
    expect(mocks.openUserInfoPopover.mock.calls[0]?.[0]).toBe("@evil:example.org");
    expect(mocks.openUserInfoPopover.mock.calls[0]?.[1]).toBe(clientId);
  });

  it("paginates via getEventReadReceipts when totalCount > inline.length, filters ignored users, and virtualizes >20 rows", async () => {
    const inlineReaders = Array.from({ length: 8 }, (_, idx) =>
      reader(`@user${idx + 1}:example.org`, `User ${idx + 1}`),
    );
    const page1Readers = Array.from({ length: 22 }, (_, idx) =>
      reader(`@user${idx + 1}:example.org`, `User ${idx + 1}`),
    );
    // Include an ignored user and self in page 1 to verify defensive filtering on fetched pages.
    page1Readers.push(reader("@ignored:example.org", "Ignored"));
    page1Readers.push(reader("@self:example.org", "Self"));

    const page2Readers = [
      reader("@user23:example.org", "User 23"),
    ];

    useIgnoredUsersStore.setState({
      byClientId: {
        [clientId]: {
          client_id: clientId,
          users: [{ client_id: clientId, user_id: "@ignored:example.org", display_name: "Ignored", avatar_url: null }],
        },
      },
    });

    mocks.getEventReadReceipts
      .mockResolvedValueOnce({
        readers: page1Readers,
        totalCount: 25,
        hasMore: true,
      } satisfies TimelineEventReadReceiptsPage)
      .mockResolvedValueOnce({
        readers: page2Readers,
        totalCount: 25,
        hasMore: false,
      } satisfies TimelineEventReadReceiptsPage);

    useTimelineReadReceiptsStore.getState().seedView(roomView, 11, {
      [eventId]: { readers: inlineReaders, totalCount: 25 },
    });

    await act(async () => {
      renderGroup();
    });

    const trigger = container.querySelector<HTMLButtonElement>("[data-read-receipt-trigger]")!;
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });

    expect(mocks.getEventReadReceipts).toHaveBeenCalledWith(roomView, 11, eventId, 0, 50);

    const popover = document.body.querySelector("[data-read-receipt-popover]")!;
    expect(popover.querySelector("[data-read-receipt-virtualized]")).not.toBeNull();
    expect(popover.querySelector('[data-read-receipt-row="@ignored:example.org"]')).toBeNull();
    expect(popover.querySelector('[data-read-receipt-row="@self:example.org"]')).toBeNull();
    expect(popover.querySelectorAll("[data-read-receipt-row]")).toHaveLength(22);

    const loadMoreButton = Array.from(popover.querySelectorAll("button"))
      .find((button) => button.textContent === "Load more");
    expect(loadMoreButton).toBeTruthy();

    await act(async () => {
      loadMoreButton?.click();
      await Promise.resolve();
    });

    expect(mocks.getEventReadReceipts).toHaveBeenCalledWith(roomView, 11, eventId, 24, 50);
    expect(popover.querySelectorAll("[data-read-receipt-row]")).toHaveLength(23);
  });

  it("closes popover on Escape, restores focus to trigger, and stops propagation to parent Escape handlers", async () => {
    const parentKeyDown = vi.fn();
    useTimelineReadReceiptsStore.getState().seedView(roomView, 1, {
      [eventId]: {
        readers: [reader("@alice:example.org", "Alice")],
        totalCount: 1,
      },
    });

    await act(async () => {
      root.render(
        createElement(
          "div",
          { onKeyDown: parentKeyDown },
          createElement(ReadReceiptGroup, {
            clientId,
            roomId,
            remoteEventId: eventId,
            senderId: "@sender:example.org",
          }),
          createElement(ReadReceiptPopoverHost, {
            clientId,
            roomId,
          }),
        ),
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>("[data-read-receipt-trigger]")!;
    await act(async () => {
      trigger.click();
    });

    const popover = document.body.querySelector<HTMLElement>("[data-read-receipt-popover]");
    expect(popover).not.toBeNull();

    await act(async () => {
      popover!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    expect(document.body.querySelector("[data-read-receipt-popover]")).toBeNull();
    expect(parentKeyDown).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    expect(mocks.tooltipOpenValues.length).toBeGreaterThan(0);
    expect(mocks.tooltipOpenValues.every((value) => typeof value === "boolean")).toBe(true);
  });

  it("does not steal focus back to trigger when closing via outside click or selecting a reader", async () => {
    useTimelineReadReceiptsStore.getState().seedView(roomView, 1, {
      [eventId]: {
        readers: [reader("@alice:example.org", "Alice")],
        totalCount: 1,
      },
    });

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement("input", { "data-composer-input": "" }),
          createElement(ReadReceiptGroup, {
            clientId,
            roomId,
            remoteEventId: eventId,
            senderId: "@sender:example.org",
          }),
          createElement(ReadReceiptPopoverHost, {
            clientId,
            roomId,
          }),
        ),
      );
    });

    const composerInput = container.querySelector<HTMLInputElement>("[data-composer-input]")!;
    const trigger = container.querySelector<HTMLButtonElement>("[data-read-receipt-trigger]")!;

    // Open popover, then click outside onto composer input -> focus stays on composer input.
    await act(async () => {
      trigger.click();
    });
    expect(document.body.querySelector("[data-read-receipt-popover]")).not.toBeNull();

    await act(async () => {
      composerInput.focus();
      composerInput.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      composerInput.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      vi.runOnlyPendingTimers();
    });

    expect(document.body.querySelector("[data-read-receipt-popover]")).toBeNull();
    expect(document.activeElement).toBe(composerInput);

    // Re-open popover, click reader row -> opens UserInfoPopover and does NOT yank focus back to trigger.
    await act(async () => {
      trigger.click();
    });
    const readerRow = document.body.querySelector<HTMLButtonElement>('[data-read-receipt-row="@alice:example.org"]')!;
    mocks.openUserInfoPopover.mockImplementation(() => {
      composerInput.focus();
    });

    await act(async () => {
      readerRow.click();
      vi.runOnlyPendingTimers();
    });

    expect(mocks.openUserInfoPopover).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(composerInput);
    expect(document.activeElement).not.toBe(trigger);
  });

  it("closes popover without stealing focus when an ancestor timeline container scrolls, but stays open when scrolling the popover list", async () => {
    useTimelineReadReceiptsStore.getState().seedView(roomView, 1, {
      [eventId]: {
        readers: [
          reader("@alice:example.org", "Alice"),
          reader("@bob:example.org", "Bob"),
        ],
        totalCount: 2,
      },
    });

    await act(async () => {
      root.render(
        createElement(
          "div",
          { "data-timeline-scroller": "" },
          createElement(ReadReceiptGroup, {
            clientId,
            roomId,
            remoteEventId: eventId,
            senderId: "@sender:example.org",
          }),
          createElement(ReadReceiptPopoverHost, {
            clientId,
            roomId,
          }),
        ),
      );
    });

    const scroller = container.querySelector<HTMLDivElement>("[data-timeline-scroller]")!;
    const trigger = container.querySelector<HTMLButtonElement>("[data-read-receipt-trigger]")!;

    await act(async () => {
      trigger.click();
    });

    const popover = document.body.querySelector<HTMLElement>("[data-read-receipt-popover]")!;
    expect(popover).not.toBeNull();
    const popoverList = popover.querySelector<HTMLElement>(".overflow-y-auto")!;
    expect(popoverList).not.toBeNull();

    // Scrolling inside the popover's own reader list MUST NOT close the popover.
    await act(async () => {
      popoverList.dispatchEvent(new Event("scroll", { bubbles: false }));
      vi.runOnlyPendingTimers();
    });
    expect(document.body.querySelector("[data-read-receipt-popover]")).not.toBeNull();

    // Scrolling an ancestor timeline container closes the popover without stealing focus back to trigger.
    await act(async () => {
      scroller.dispatchEvent(new Event("scroll", { bubbles: false }));
      vi.runOnlyPendingTimers();
    });

    expect(document.body.querySelector("[data-read-receipt-popover]")).toBeNull();
    expect(document.activeElement).not.toBe(trigger);
  });

  it("shares a single popover across multiple rows, smoothly retargets from row A to row B, and toggles closed on second click", async () => {
    useTimelineReadReceiptsStore.getState().seedView(roomView, 1, {
      "$msg-a": {
        readers: [reader("@alice:example.org", "Alice")],
        totalCount: 1,
      },
      "$msg-b": {
        readers: [
          reader("@bob:example.org", "Bob"),
          reader("@carol:example.org", "Carol"),
        ],
        totalCount: 2,
      },
    });

    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(
            "div",
            { "data-row": "a" },
            createElement(ReadReceiptGroup, {
              clientId,
              roomId,
              remoteEventId: "$msg-a",
              senderId: "@sender:example.org",
            }),
          ),
          createElement(
            "div",
            { "data-row": "b" },
            createElement(ReadReceiptGroup, {
              clientId,
              roomId,
              remoteEventId: "$msg-b",
              senderId: "@sender:example.org",
            }),
          ),
          createElement(ReadReceiptPopoverHost, {
            clientId,
            roomId,
          }),
        ),
      );
    });

    const triggerA = container.querySelector<HTMLButtonElement>('[data-row="a"] [data-read-receipt-trigger]')!;
    const triggerB = container.querySelector<HTMLButtonElement>('[data-row="b"] [data-read-receipt-trigger]')!;
    expect(triggerA.getAttribute("aria-expanded")).toBe("false");
    expect(triggerB.getAttribute("aria-expanded")).toBe("false");
    expect(document.body.querySelectorAll("[data-read-receipt-popover]")).toHaveLength(0);

    // Click row A -> single popover opens for row A.
    await act(async () => {
      triggerA.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      triggerA.click();
    });
    expect(document.body.querySelectorAll("[data-read-receipt-popover]")).toHaveLength(1);
    expect(
      document.body.querySelector("[data-read-receipt-popover]")?.getAttribute("data-read-receipt-event-id"),
    ).toBe("$msg-a");
    expect(document.body.querySelector("[data-read-receipt-popover]")?.textContent).toContain("Alice");
    expect(triggerA.getAttribute("aria-expanded")).toBe("true");
    expect(triggerB.getAttribute("aria-expanded")).toBe("false");

    // Click row B -> retargets the single shared popover to row B without duplicating popovers.
    await act(async () => {
      triggerB.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      triggerB.click();
    });
    expect(document.body.querySelectorAll("[data-read-receipt-popover]")).toHaveLength(1);
    expect(
      document.body.querySelector("[data-read-receipt-popover]")?.getAttribute("data-read-receipt-event-id"),
    ).toBe("$msg-b");
    expect(document.body.querySelector("[data-read-receipt-popover]")?.textContent).toContain("Bob");
    expect(document.body.querySelector("[data-read-receipt-popover]")?.textContent).toContain("Carol");
    expect(triggerA.getAttribute("aria-expanded")).toBe("false");
    expect(triggerB.getAttribute("aria-expanded")).toBe("true");

    // Click row B again -> toggles closed cleanly.
    await act(async () => {
      triggerB.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      triggerB.click();
    });
    expect(document.body.querySelectorAll("[data-read-receipt-popover]")).toHaveLength(0);
    expect(triggerA.getAttribute("aria-expanded")).toBe("false");
    expect(triggerB.getAttribute("aria-expanded")).toBe("false");
  });
});
