// @vitest-environment happy-dom
import { act, useLayoutEffect, useRef } from "react";
import { expect, it, vi } from "vitest";
import { createRoot } from "react-dom/client";
import { useTimelineViewportState } from "@/features/timeline/components/messages/use-timeline-viewport-state";
import type { ScrollPanel } from "@/features/timeline/components/messages/scroll-panel";

it("emits the fresh visible fully-read target once positioning becomes ready", async () => {
  vi.useFakeTimers();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => window.setTimeout(() => callback(0), 16));
  const node = document.createElement("div");
  node.innerHTML = '<div class="mx_RoomView_MessageList"><div data-timeline-remote-event-id="$visible" data-timeline-fully-read-marker-event="true" data-timeline-read-receipt-event="true">Visible</div></div>';
  node.getBoundingClientRect = () => new DOMRect(0, 0, 400, 500);
  (node.firstElementChild!.firstElementChild! as HTMLElement).getBoundingClientRect = () => new DOMRect(0, 20, 400, 30);
  const container = document.createElement("div");
  document.body.append(container, node);
  const root = createRoot(container);
  const onVisibleFullyRead = vi.fn();
  function Host({ ready }: { ready: boolean }) {
    const panel = useRef({ isAtBottom: () => true, getScrollNode: () => node } as ScrollPanel);
    const { scheduleViewportStateUpdate } = useTimelineViewportState({
      eventsLength: 1,
      isViewingHistory: false,
      items: [],
      onVisibleFullyReadChange: ready ? onVisibleFullyRead : undefined,
      scrollPanelRef: panel,
    });
    useLayoutEffect(() => { if (ready) scheduleViewportStateUpdate(); }, [ready, scheduleViewportStateUpdate]);
    return null;
  }
  try {
    await act(async () => root.render(<Host ready={false} />));
    await act(async () => { vi.advanceTimersByTime(20); });
    expect(onVisibleFullyRead).not.toHaveBeenCalled();
    await act(async () => root.render(<Host ready />));
    await act(async () => { vi.advanceTimersByTime(20); });
    expect(onVisibleFullyRead).toHaveBeenCalledWith("$visible");
  } finally {
    await act(async () => root.unmount());
    node.remove(); container.remove();
    vi.restoreAllMocks(); vi.useRealTimers();
  }
});
