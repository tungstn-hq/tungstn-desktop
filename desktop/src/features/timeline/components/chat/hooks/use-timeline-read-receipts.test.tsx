// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  eventWithId,
  ImperativeHarness,
  type MarkReadUpToEvent,
  mockSendFullyReadMarker,
  mockScopedReceipt,
} from "./use-timeline-read-receipts-test-harness";

const ROOM_SCOPE = { kind: "room" } as const;
const ROOM_VIEW = { clientId: "client", roomId: "!room:example.com", scope: ROOM_SCOPE };

describe("useTimelineReadReceipts", () => {
  let container: HTMLDivElement;
  let root: Root;
  let hasFocus = true;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    mockScopedReceipt.mockReset().mockResolvedValue(undefined);
    mockSendFullyReadMarker.mockReset();
    mockSendFullyReadMarker.mockResolvedValue(undefined);
    hasFocus = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => hasFocus);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it("passes the private receipt preference when public read receipts are disabled and leaves m.fully_read to leave-sync", async () => {
    let current!: MarkReadUpToEvent;

    await act(async () => {
      root.render(
        createElement(ImperativeHarness, {
          enabled: true,
          publicReadReceipt: false,
          clientId: "client",
          roomId: "!room:example.com",
          scope: ROOM_SCOPE,
          generation: 1,
          events: [eventWithId("$1"), eventWithId("$2")],
          onReady: (mark) => {
            current = mark;
          },
        }),
      );
    });

    await act(async () => {
      current({ fullyReadEventId: "$2", readReceiptEventId: "$2" });
    });

    expect(mockSendFullyReadMarker).not.toHaveBeenCalled();
    expect(mockScopedReceipt).toHaveBeenCalledTimes(1);
    expect(mockScopedReceipt).toHaveBeenCalledWith(ROOM_VIEW, 1, "$2", "m.read.private");
  });

  it("does not send receipts while disabled or while the app is unfocused", async () => {
    let current!: MarkReadUpToEvent;
    hasFocus = false;

    await act(async () => {
      root.render(
        createElement(ImperativeHarness, {
          enabled: true,
          clientId: "client",
          roomId: "!room:example.com",
          scope: ROOM_SCOPE,
          generation: 1,
          events: [eventWithId("$1"), eventWithId("$2")],
          onReady: (mark) => {
            current = mark;
          },
        }),
      );
    });

    await act(async () => {
      current({ fullyReadEventId: "$2", readReceiptEventId: "$2" });
    });

    hasFocus = true;
    await act(async () => {
      root.render(
        createElement(ImperativeHarness, {
          enabled: false,
          clientId: "client",
          roomId: "!room:example.com",
          scope: ROOM_SCOPE,
          generation: 1,
          events: [eventWithId("$1"), eventWithId("$2")],
          onReady: (mark) => {
            current = mark;
          },
        }),
      );
    });

    await act(async () => {
      current({ fullyReadEventId: "$2", readReceiptEventId: "$2" });
    });

    expect(mockSendFullyReadMarker).not.toHaveBeenCalled();
    expect(mockScopedReceipt).not.toHaveBeenCalled();
  });

  it("only dispatches read receipts for readReceiptEventId and ignores fullyReadEventId-only targets", async () => {
    let current!: MarkReadUpToEvent;

    await act(async () => {
      root.render(
        createElement(ImperativeHarness, {
          enabled: true,
          clientId: "client",
          roomId: "!room:example.com",
          scope: ROOM_SCOPE,
          generation: 1,
          events: [eventWithId("$remote"), eventWithId("$own")],
          onReady: (mark) => {
            current = mark;
          },
        }),
      );
    });

    await act(async () => {
      current({ fullyReadEventId: "$own", readReceiptEventId: "$remote" });
      current({ fullyReadEventId: "$own", readReceiptEventId: null });
    });

    expect(mockSendFullyReadMarker).not.toHaveBeenCalled();
    expect(mockScopedReceipt).toHaveBeenCalledTimes(1);
    expect(mockScopedReceipt).toHaveBeenCalledWith(ROOM_VIEW, 1, "$remote", "m.read");
  });

  it("allows retrying the same event when sending fails", async () => {
    let current!: MarkReadUpToEvent;
    mockScopedReceipt.mockRejectedValueOnce(new Error("send failed"));

    await act(async () => {
      root.render(
        createElement(ImperativeHarness, {
          enabled: true,
          clientId: "client",
          roomId: "!room:example.com",
          scope: ROOM_SCOPE,
          generation: 1,
          events: [eventWithId("$1"), eventWithId("$2")],
          onReady: (mark) => {
            current = mark;
          },
        }),
      );
    });

    let firstOutcome!: boolean;
    let secondOutcome!: boolean;
    await act(async () => {
      firstOutcome = await current({ fullyReadEventId: "$2", readReceiptEventId: "$2" });
    });
    await act(async () => {
      secondOutcome = await current({ fullyReadEventId: "$2", readReceiptEventId: "$2" });
    });

    expect(firstOutcome).toBe(false);
    expect(secondOutcome).toBe(true);
    expect(mockSendFullyReadMarker).not.toHaveBeenCalled();
    expect(mockScopedReceipt).toHaveBeenCalledTimes(2);
    expect(mockScopedReceipt).toHaveBeenNthCalledWith(1, ROOM_VIEW, 1, "$2", "m.read");
    expect(mockScopedReceipt).toHaveBeenNthCalledWith(2, ROOM_VIEW, 1, "$2", "m.read");
  });

  it("drops stale callbacks and late failures across scope, account and generation changes", async () => {
    let current!: MarkReadUpToEvent;
    let reject!: (error: Error) => void;
    mockScopedReceipt.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail; }));
    const targets = { fullyReadEventId: "$reply", readReceiptEventId: "$reply" };
    const render = (clientId: string, rootId: string, generation?: number) => act(async () => {
      root.render(createElement(ImperativeHarness, {
        clientId, roomId: "!r:test", enabled: true, publicReadReceipt: false, events: [],
        scope: { kind: "thread", root_event_id: rootId }, generation, onReady: (fn) => { current = fn; },
      }));
    });

    await render("a", "$A", 1);
    const old = current;
    old(targets);
    await render("a", "$B", 2);
    const b = current;
    await render("other", "$A", 3);
    old(targets);
    b(targets);
    current(targets);
    await act(async () => reject(new Error("retired")));
    current(targets);
    expect(mockScopedReceipt.mock.calls).toEqual([
      [{ clientId: "a", roomId: "!r:test", scope: { kind: "thread", root_event_id: "$A" } }, 1, "$reply", "m.read.private"],
      [{ clientId: "other", roomId: "!r:test", scope: { kind: "thread", root_event_id: "$A" } }, 3, "$reply", "m.read.private"],
    ]);

    await render("other", "$A", undefined);
    current(targets);
    expect(mockScopedReceipt).toHaveBeenCalledTimes(2);
    expect(mockSendFullyReadMarker).not.toHaveBeenCalled();
  });

  it("deduplicates scoped main receipts and requires an active generation without sending m.fully_read", async () => {
    let current!: MarkReadUpToEvent;
    const events = [eventWithId("$1"), eventWithId("$2"), eventWithId("$3")];

    await act(async () => {
      root.render(createElement(ImperativeHarness, {
        clientId: "client",
        roomId: "!room:example.com",
        enabled: true,
        publicReadReceipt: true,
        events,
        scope: ROOM_SCOPE,
        generation: 4,
        onReady: (fn) => { current = fn; },
      }));
    });

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(mockScopedReceipt).not.toHaveBeenCalled();
    expect(mockSendFullyReadMarker).not.toHaveBeenCalled();

    await act(async () => {
      current({ fullyReadEventId: "$2", readReceiptEventId: "$2" });
      current({ fullyReadEventId: "$2", readReceiptEventId: "$2" });
      current({ fullyReadEventId: "$3", readReceiptEventId: null });
    });

    expect(mockScopedReceipt.mock.calls).toEqual([
      [ROOM_VIEW, 4, "$2", "m.read"],
    ]);
    expect(mockSendFullyReadMarker).not.toHaveBeenCalled();

    await act(async () => {
      root.render(createElement(ImperativeHarness, {
        clientId: "client",
        roomId: "!room:example.com",
        enabled: true,
        publicReadReceipt: true,
        events,
        scope: ROOM_SCOPE,
        generation: undefined,
        onReady: (fn) => { current = fn; },
      }));
    });
    await act(async () => {
      current({ fullyReadEventId: "$3", readReceiptEventId: "$3" });
    });
    expect(mockScopedReceipt).toHaveBeenCalledTimes(1);
    expect(mockSendFullyReadMarker).not.toHaveBeenCalled();
  });

  it("never sends fully-read markers for thread scopes even when fullyReadEventId is provided", async () => {
    let current!: MarkReadUpToEvent;

    await act(async () => {
      root.render(createElement(ImperativeHarness, {
        clientId: "client",
        roomId: "!room:example.com",
        enabled: true,
        publicReadReceipt: true,
        events: [eventWithId("$root"), eventWithId("$reply")],
        scope: { kind: "thread", root_event_id: "$root" },
        generation: 2,
        onReady: (fn) => { current = fn; },
      }));
    });

    await act(async () => {
      current({ fullyReadEventId: "$reply", readReceiptEventId: "$reply" });
    });

    expect(mockScopedReceipt.mock.calls).toEqual([
      [{ clientId: "client", roomId: "!room:example.com", scope: { kind: "thread", root_event_id: "$root" } }, 2, "$reply", "m.read"],
    ]);
    expect(mockSendFullyReadMarker).not.toHaveBeenCalled();
  });

  it("blocks sends when native isWindowFocused is false or document is hidden, even if document.hasFocus is true", async () => {
    let current!: MarkReadUpToEvent;

    await act(async () => {
      root.render(
        createElement(ImperativeHarness, {
          enabled: true,
          isWindowFocused: false,
          clientId: "client",
          roomId: "!room:example.com",
          scope: ROOM_SCOPE,
          generation: 1,
          events: [eventWithId("$1"), eventWithId("$2")],
          onReady: (mark) => {
            current = mark;
          },
        }),
      );
    });

    await act(async () => {
      current({ fullyReadEventId: "$2", readReceiptEventId: "$2" });
    });
    expect(mockSendFullyReadMarker).not.toHaveBeenCalled();
    expect(mockScopedReceipt).not.toHaveBeenCalled();

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    try {
      await act(async () => {
        root.render(
          createElement(ImperativeHarness, {
            enabled: true,
            isWindowFocused: true,
            clientId: "client",
            roomId: "!room:example.com",
            scope: ROOM_SCOPE,
            generation: 1,
            events: [eventWithId("$1"), eventWithId("$2")],
            onReady: (mark) => {
              current = mark;
            },
          }),
        );
      });
      await act(async () => {
        current({ fullyReadEventId: "$2", readReceiptEventId: "$2" });
      });
      expect(mockSendFullyReadMarker).not.toHaveBeenCalled();
      expect(mockScopedReceipt).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "visible",
      });
    }
  });
});
