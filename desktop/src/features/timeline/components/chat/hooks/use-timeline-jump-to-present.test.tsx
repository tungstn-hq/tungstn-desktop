// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bridgeMocks, deferred, setupTimelineStoreTest, textEvent } from "@/features/timeline/state/timeline-store-test-harness";
import { useTimelineStore } from "@/features/timeline/state/timeline-store";
import { getTimelineEventFocus } from "@/features/timeline/state/timeline-store-access";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useTimelineJumpToPresent } from "./use-timeline-jump-to-present";

const clientId = "client-1";
const roomId = "!room:example.com";
let container: HTMLDivElement;
let root: Root;
let jump: () => void;
const panel = { current: { scrollToBottom: vi.fn(), scrollToEvent: vi.fn() } };

beforeEach(() => {
  setupTimelineStoreTest();
  vi.useFakeTimers();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => window.setTimeout(() => callback(0), 16));
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((frame) => window.clearTimeout(frame));
  useClientStore.setState({ activeClientId: clientId });
  useRoomStore.setState({ activeRoomId: roomId });
  panel.current.scrollToBottom.mockClear();
  bridgeMocks.openRoomTimeline.mockResolvedValue({ subscriptionId: "live", initialEvents: [textEvent("$latest", "Synced")] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useTimelineStore.getState().clearAll();
  useClientStore.setState({ activeClientId: null });
  useRoomStore.setState({ activeRoomId: null });
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function Host({ isViewingHistory = true }: { isViewingHistory?: boolean }) {
  jump = useTimelineJumpToPresent({
    clientId, roomId, isViewingHistory, openError: false,
    openTimeline: useTimelineStore.getState().openTimeline,
    clearUnavailable: () => useTimelineStore.getState().clearEventFocusRequest(clientId, roomId),
    timelinePanelRef: panel,
  });
  return null;
}

it("opens latest and scrolls after the live snapshot is installed", async () => {
  useTimelineStore.getState().requestEventFocus(clientId, roomId, "$saved");
  await act(async () => root.render(<Host />));
  await act(async () => jump());
  expect(getTimelineEventFocus(clientId, roomId)).toBeUndefined();
  expect(panel.current.scrollToBottom).not.toHaveBeenCalled();
  await act(async () => { vi.advanceTimersByTime(16); });
  expect(panel.current.scrollToBottom).toHaveBeenCalledOnce();
});

it("scrolls an already-live view without reopening its subscription", async () => {
  await act(async () => root.render(<Host isViewingHistory={false} />));
  await act(async () => jump());
  expect(bridgeMocks.openRoomTimeline).not.toHaveBeenCalled();
  expect(panel.current.scrollToBottom).toHaveBeenCalledOnce();
});

it("preserves the pending restoration when opening latest fails", async () => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  bridgeMocks.openRoomTimeline.mockRejectedValue(new Error("offline"));
  useTimelineStore.getState().requestEventFocus(clientId, roomId, "$saved");
  await act(async () => root.render(<Host />));
  await act(async () => jump());
  await act(async () => { vi.advanceTimersByTime(16); });
  expect(panel.current.scrollToBottom).not.toHaveBeenCalled();
  expect(getTimelineEventFocus(clientId, roomId)?.eventId).toBe("$saved");
});

it.each(["focus", "account", "room", "unmount"])("cancels a queued latest scroll after a newer %s change", async (change) => {
  await act(async () => root.render(<Host />));
  await act(async () => jump());
  expect(panel.current.scrollToBottom).not.toHaveBeenCalled();
  await act(async () => {
    if (change === "focus") useTimelineStore.getState().requestEventFocus(clientId, roomId, "$new-target");
    if (change === "account") useClientStore.setState({ activeClientId: "client-2" });
    if (change === "room") useRoomStore.setState({ activeRoomId: "!other:example.com" });
    if (change === "unmount") root.render(null);
  });
  await act(async () => { vi.advanceTimersByTime(16); });
  expect(panel.current.scrollToBottom).not.toHaveBeenCalled();
  if (change === "focus") expect(getTimelineEventFocus(clientId, roomId)?.eventId).toBe("$new-target");
});

it("ignores a live reply superseded by a new focus request", async () => {
  const opening = deferred<{ subscriptionId: string; initialEvents: ReturnType<typeof textEvent>[] }>();
  bridgeMocks.openRoomTimeline.mockReturnValue(opening.promise);
  await act(async () => root.render(<Host />));
  await act(async () => jump());
  useTimelineStore.getState().requestEventFocus(clientId, roomId, "$new-target");
  await act(async () => { opening.resolve({ subscriptionId: "late", initialEvents: [textEvent("$latest", "Synced")] }); });
  await act(async () => { vi.advanceTimersByTime(16); });
  expect(panel.current.scrollToBottom).not.toHaveBeenCalled();
  expect(getTimelineEventFocus(clientId, roomId)?.eventId).toBe("$new-target");
});
