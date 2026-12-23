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

  it("passes the private receipt preference when public read receipts are disabled", async () => {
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

    expect(mockSendFullyReadMarker).toHaveBeenCalledTimes(1);
    expect(mockSendFullyReadMarker).toHaveBeenCalledWith("client", "!room:example.com", "$2");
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

  it("can advance the fully-read marker past the read receipt target", async () => {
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
    });

    expect(mockSendFullyReadMarker).toHaveBeenCalledTimes(1);
    expect(mockSendFullyReadMarker).toHaveBeenCalledWith("client", "!room:example.com", "$own");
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

    await act(async () => {
      current({ fullyReadEventId: "$2", readReceiptEventId: "$2" });
      await Promise.resolve();
    });
    await act(async () => {
      current({ fullyReadEventId: "$2", readReceiptEventId: "$2" });
    });

    expect(mockSendFullyReadMarker).toHaveBeenCalledTimes(1);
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

  it("sends both scoped main receipt and fully-read marker on explicit main-room interactions without passive writes", async () => {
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

    // Passive mount and focus return stay completely silent for scoped room mode.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(mockScopedReceipt).not.toHaveBeenCalled();
    expect(mockSendFullyReadMarker).not.toHaveBeenCalled();

    // Explicit interaction advances both receipt and m.fully_read.
    await act(async () => {
      current({ fullyReadEventId: "$2", readReceiptEventId: "$2" });
    });
    // Repeated same target and older target must not resend or regress m.fully_read.
    await act(async () => {
      current({ fullyReadEventId: "$2", readReceiptEventId: "$2" });
      current({ fullyReadEventId: "$1", readReceiptEventId: "$2" });
    });
    // Advancing to a newer event (even with readReceiptEventId: null, e.g. own/redacted/state) sends m.fully_read.
    await act(async () => {
      current({ fullyReadEventId: "$3", readReceiptEventId: null });
    });

    expect(mockScopedReceipt.mock.calls).toEqual([
      [ROOM_VIEW, 4, "$2", "m.read"],
    ]);
    expect(mockSendFullyReadMarker.mock.calls).toEqual([
      ["client", "!room:example.com", "$2"],
      ["client", "!room:example.com", "$3"],
    ]);

    // Without an active generation, scoped room interactions send nothing.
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
    expect(mockSendFullyReadMarker).toHaveBeenCalledTimes(2);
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

  it("deduplicates main-room fully-read markers against a shared tracker and clears on failure", async () => {
    let current!: MarkReadUpToEvent;
    let sent: string | null = "$2";
    const tracker = {
      isAlreadySent: vi.fn((id: string) => sent === id),
      markSent: vi.fn((id: string) => { sent = id; }),
      clearFailed: vi.fn((id: string) => { if (sent === id) sent = null; }),
    };

    await act(async () => {
      root.render(createElement(ImperativeHarness, {
        clientId: "client",
        roomId: "!room:example.com",
        enabled: true,
        publicReadReceipt: false,
        events: [eventWithId("$2"), eventWithId("$3")],
        scope: { kind: "room" },
        generation: 1,
        fullyReadTracker: tracker,
        onReady: (fn) => { current = fn; },
      }));
    });

    await act(async () => {
      current({ fullyReadEventId: "$2", readReceiptEventId: "$2" });
    });
    expect(mockSendFullyReadMarker).not.toHaveBeenCalled();
    expect(mockScopedReceipt).toHaveBeenCalledTimes(1);

    mockSendFullyReadMarker.mockRejectedValueOnce(new Error("network"));
    await act(async () => {
      current({ fullyReadEventId: "$3", readReceiptEventId: null });
      await Promise.resolve();
    });
    expect(tracker.clearFailed).toHaveBeenCalledWith("$3");

    await act(async () => {
      current({ fullyReadEventId: "$3", readReceiptEventId: null });
    });
    expect(mockSendFullyReadMarker).toHaveBeenCalledTimes(2);
    expect(mockSendFullyReadMarker).toHaveBeenLastCalledWith("client", "!room:example.com", "$3");
  });

});
