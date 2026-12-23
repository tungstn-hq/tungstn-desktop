import { describe, expect, it, vi } from "vitest";
import { NavigationClickQueue } from "./navigation-click-queue";

describe("notification navigation delivery", () => {
  it("queues until ready, retains unacknowledged intent on reload and does not replay acknowledged clicks", () => {
    const send = vi.fn();
    const queue = new NavigationClickQueue(send);
    queue.enqueue({ clientId: "inactive", roomId: "!room", eventId: "$event" });
    expect(send).not.toHaveBeenCalled();
    queue.setReady(true);
    const first = send.mock.calls[0]![0];
    expect(first).toMatchObject({ clientId: "inactive", roomId: "!room", eventId: "$event" });
    queue.setReady(false);
    queue.setReady(true);
    expect(send).toHaveBeenCalledTimes(2);
    queue.acknowledge(first.requestId);
    queue.setReady(true);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("lets the latest deliberate click win and ignores stale acknowledgements", () => {
    const send = vi.fn();
    const queue = new NavigationClickQueue(send);
    queue.setReady(true);
    queue.enqueue({ clientId: "a", roomId: "!one", eventId: "$one" });
    const oldId = send.mock.calls[0]![0].requestId;
    queue.enqueue({ clientId: "b", roomId: "!two", eventId: "$two" });
    queue.acknowledge(oldId);
    queue.setReady(true);
    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ clientId: "b", eventId: "$two" });
  });
});
