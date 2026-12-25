import type { TimelineEventData, TimelineScope } from "@/core/types";
import { vi } from "vitest";
import {
  useTimelineReadReceipts,
  type FullyReadMarkerTracker,
} from "./use-timeline-read-receipts";

const bridgeMocks = vi.hoisted(() => ({
  sendTimelineReadReceipt: vi.fn(),
  sendFullyReadMarker: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  sendTimelineReadReceipt: (...args: unknown[]) => bridgeMocks.sendTimelineReadReceipt(...args),
  sendFullyReadMarker: (...args: unknown[]) => bridgeMocks.sendFullyReadMarker(...args),
}));

export const mockScopedReceipt = bridgeMocks.sendTimelineReadReceipt;
export const mockSendFullyReadMarker = bridgeMocks.sendFullyReadMarker;

export type MarkReadUpToEvent = ReturnType<typeof useTimelineReadReceipts>;

interface HarnessProps {
  enabled: boolean;
  isWindowFocused?: boolean;
  publicReadReceipt?: boolean;
  clientId: string;
  roomId: string;
  events: TimelineEventData[];
  scope: TimelineScope;
  generation?: number;
  fullyReadTracker?: FullyReadMarkerTracker;
}

export function ImperativeHarness({
  enabled,
  isWindowFocused,
  publicReadReceipt = true,
  clientId,
  roomId,
  events,
  scope,
  generation,
  fullyReadTracker,
  onReady,
}: HarnessProps & { onReady: (markReadUpToEvent: MarkReadUpToEvent) => void }) {
  const markReadUpToEvent = useTimelineReadReceipts({
    enabled,
    isWindowFocused,
    publicReadReceipt,
    clientId,
    roomId,
    events,
    scope,
    generation,
    fullyReadTracker,
  });
  onReady(markReadUpToEvent);
  return null;
}

export function eventWithId(eventId: string): TimelineEventData {
  return {
    timeline_item_id: `item-${eventId}`,
    event_or_transaction_id: eventId,
    remote_event_id: eventId,
  } as TimelineEventData;
}
