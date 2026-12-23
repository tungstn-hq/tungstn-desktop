// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { AppEvent, TimelineItemData } from "@/core/types";
import { textEvent } from "@/core/events/handlers/event-handlers-test-fixtures";
import { getRoomThreadCard } from "@/core/bridge/rooms";
import { onCoreEvent } from "@/core/bridge/events";
import { projectThreadRoots } from "../thread-room-projection";
import { useThreadCardUpdates } from "./use-thread-card-updates";

vi.mock("@/core/bridge/rooms", () => ({ getRoomThreadCard: vi.fn() }));
vi.mock("@/core/bridge/events", () => ({ onCoreEvent: vi.fn(() => () => {}) }));

const roomId = "!history:example.org";
const id = "$parked";
const original = textEvent(id, "@author:example.org", 1);
const oldReply = textEvent("$old", "@peer:example.org", 2);
const newReply = textEvent("$new", "@peer:example.org", 3);
const items: TimelineItemData[] = [{
  type: "Event",
  event: {
    ...original,
    thread_reply_count: 100,
    latest_thread_reply: { state: "Ready", event: oldReply },
  },
}];
const none = new Set<string>();
const activity: AppEvent = {
  domain: "ThreadListActivity",
  payload: {
    client_id: "reader",
    room_id: roomId,
    root_id: id,
    timestamp: 3,
  },
};

function History({ enabled = true, open, entries = items }: { enabled?: boolean; open?: string; entries?: TimelineItemData[] }) {
  const fresh = useThreadCardUpdates("reader", roomId, 1, enabled, entries, open);
  const card = projectThreadRoots(entries, none, null, none, undefined, open, fresh).cards.get(id);
  return <span>{card?.count} {card?.latest?.timestamp}</span>;
}

afterEach(() => { vi.clearAllMocks(); vi.useRealTimers(); });

it("ignores stray off-window threaded replies instead of fetching detached originals", async () => {
  vi.useFakeTimers();
  const stray: TimelineItemData[] = [
    { type: "Event", event: { ...oldReply, thread_root_event_id: "$off-window" } },
  ];
  const node = document.createElement("div");
  const root = createRoot(node);
  try {
    await act(async () => root.render(<History entries={stray} />));
    const notify = vi.mocked(onCoreEvent).mock.calls[0]![0];
    notify({
      domain: "ThreadListActivity",
      payload: { client_id: "reader", room_id: roomId, root_id: "$off-window", timestamp: 5 },
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(getRoomThreadCard).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); }
});

it("hydrates an in-window root whose latest_thread_reply is missing once and discards stale room responses", async () => {
  vi.useFakeTimers();
  const unbundled: TimelineItemData[] = [{
    type: "Event",
    event: { ...original, thread_reply_count: 4, latest_thread_reply: null },
  }];
  let resolveOld!: (value: { count: number; latest: typeof oldReply }) => void;
  vi.mocked(getRoomThreadCard)
    .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
    .mockResolvedValueOnce({ count: 5, latest: newReply });

  function Scoped({ room, generation }: { room: string; generation: number }) {
    const fresh = useThreadCardUpdates("reader", room, generation, true, unbundled);
    const card = projectThreadRoots(unbundled, none, null, none, null, undefined, fresh).cards.get(id);
    return <span>{room}|{card?.count}|{card?.latest?.timestamp}</span>;
  }

  const node = document.createElement("div");
  const root = createRoot(node);
  try {
    await act(async () => root.render(<Scoped room="old" generation={1} />));
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    await act(async () => root.render(<Scoped room="new" generation={2} />));
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(node.textContent).toBe("new|5|3");
    await act(async () => { resolveOld({ count: 4, latest: oldReply }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(node.textContent).toBe("new|5|3");
    expect(getRoomThreadCard).toHaveBeenCalledTimes(2);
  } finally { await act(async () => root.unmount()); }
});

it("updates a parked root once from the server across duplicate notifications and a reader close", async () => {
  vi.useFakeTimers();
  const node = document.createElement("div");
  const root = createRoot(node);
  type ServerCard = Awaited<ReturnType<typeof getRoomThreadCard>>;
  let receive!: (card: ServerCard) => void;
  const pending = new Promise<ServerCard>((resolve) => { receive = resolve; });
  vi.mocked(getRoomThreadCard).mockReturnValueOnce(pending).mockResolvedValue({ count: 101, latest: newReply });
  try {
    await act(async () => root.render(<History open={id} />));
    expect(node.textContent).toBe("100 2");
    const notify = vi.mocked(onCoreEvent).mock.calls[0]![0];
    notify(activity);
    notify(activity);
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(getRoomThreadCard).toHaveBeenCalledTimes(1);
    expect(getRoomThreadCard).toHaveBeenCalledWith("reader", roomId, id);
    await act(async () => root.render(<History />));
    await act(async () => { receive({ count: 100, latest: oldReply }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(node.textContent).toBe("101 3");
    expect(getRoomThreadCard).toHaveBeenCalledTimes(2);
    notify(activity);
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(node.textContent).toBe("101 3");
  } finally { await act(async () => root.unmount()); }
});

it("stays unsubscribed while disabled and discards a pending close from the old view", async () => {
  vi.useFakeTimers();
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<History enabled={false} />));
    expect(onCoreEvent).not.toHaveBeenCalled();
    await act(async () => root.render(<History open={id} />));
    await act(async () => root.render(<History enabled={false} />));
    await act(async () => { await vi.advanceTimersByTimeAsync(150); });
    expect(getRoomThreadCard).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); }
});
