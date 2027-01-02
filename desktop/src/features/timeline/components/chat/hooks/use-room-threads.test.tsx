// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomThreadPage, RoomThreadSummary } from "@/core/types";
import { useRoomThreads, type RoomThreadsListState } from "./use-room-threads";

const mocks = vi.hoisted(() => ({
  listRoomThreads: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  listRoomThreads: mocks.listRoomThreads,
}));

vi.mock("@/core/bridge/events", () => ({
  onCoreEvent: () => () => {},
}));

function makeThreadRow(rootId: string, hasUnread = true): RoomThreadSummary {
  return {
    rootId,
    latestActivity: 1_000,
    content: { type: "Text", body: `Root ${rootId}`, format: null, formatted_body: null },
    rootSender: { userId: "@alice:example.org", name: "Alice", avatarUrl: null },
    latestReply: {
      eventId: `${rootId}-reply`,
      sender: { userId: "@alice:example.org", name: "Alice", avatarUrl: null },
      timestamp: 1_000,
      content: { type: "Text", body: "Reply", format: null, formatted_body: null },
    },
    hasUnread,
    hasMention: false,
  };
}

describe("useRoomThreads local-first seeding", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.listRoomThreads.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it("seeds immediately from local EventCache with source undefined and defers remote /threads post-paint", async () => {
    const localPage: RoomThreadPage = {
      source: "loaded",
      rows: [makeThreadRow("$local-unread", true)],
      scannedEvents: 50,
    };
    const serverPage: RoomThreadPage = {
      source: "server",
      rows: [makeThreadRow("$local-unread", true), makeThreadRow("$server-unread", true)],
      next: null,
    };
    mocks.listRoomThreads
      .mockResolvedValueOnce(localPage)
      .mockResolvedValueOnce(serverPage);

    let latest!: RoomThreadsListState;
    function Harness({ roomId }: { roomId: string }) {
      latest = useRoomThreads("client-1", roomId, undefined, {
        seedFromLoaded: true,
        ownUserId: "@self:example.org",
      }).state;
      return null;
    }

    await act(async () => {
      root.render(createElement(Harness, { roomId: "!room-a:example.org" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Initial call used loadedOnly = true; seeded rows are available immediately while source stays undefined.
    expect(mocks.listRoomThreads).toHaveBeenCalledTimes(1);
    expect(mocks.listRoomThreads).toHaveBeenCalledWith("client-1", "!room-a:example.org", null, true);
    expect(latest.rows.map((r) => r.rootId)).toEqual(["$local-unread"]);
    expect(latest.source).toBeUndefined();
    expect(latest.busy).toBe(true);

    // Post-paint triggers the authoritative remote /threads request (loadedOnly = false).
    await act(async () => {
      await vi.runAllTimersAsync();
      await Promise.resolve();
    });

    expect(mocks.listRoomThreads).toHaveBeenCalledTimes(2);
    expect(mocks.listRoomThreads).toHaveBeenLastCalledWith(
      "client-1",
      "!room-a:example.org",
      null,
      false,
    );
    expect(latest.source).toBe("server");
    expect(latest.busy).toBe(false);
    expect(latest.rows.map((r) => r.rootId)).toEqual(["$local-unread", "$server-unread"]);
  });

  it("cancels deferred remote /threads refresh when switching rooms before post-paint fires", async () => {
    mocks.listRoomThreads.mockResolvedValue({
      source: "loaded",
      rows: [],
      scannedEvents: 20,
    });

    function Harness({ roomId }: { roomId: string }) {
      useRoomThreads("client-1", roomId, undefined, { seedFromLoaded: true });
      return null;
    }

    await act(async () => {
      root.render(createElement(Harness, { roomId: "!room-a:example.org" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.listRoomThreads).toHaveBeenCalledTimes(1);
    expect(mocks.listRoomThreads).toHaveBeenCalledWith("client-1", "!room-a:example.org", null, true);

    // Switch away before post-paint timer runs -> room A never fires a remote /threads call.
    await act(async () => {
      root.render(createElement(Harness, { roomId: "!room-b:example.org" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await vi.runAllTimersAsync();
      await Promise.resolve();
    });

    expect(mocks.listRoomThreads).toHaveBeenCalledWith("client-1", "!room-a:example.org", null, true);
    expect(mocks.listRoomThreads).not.toHaveBeenCalledWith(
      "client-1",
      "!room-a:example.org",
      null,
      false,
    );
    expect(mocks.listRoomThreads).toHaveBeenCalledWith("client-1", "!room-b:example.org", null, true);
    expect(mocks.listRoomThreads).toHaveBeenCalledWith("client-1", "!room-b:example.org", null, false);
  });
});
