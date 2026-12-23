// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SearchIndexStatus } from "@/core/types";
import { getSearchIndexStatus } from "@/core/bridge/rooms";
import { useSearchIndexStatus } from "./use-search-index-status";

vi.mock("@/core/bridge/rooms", () => ({ getSearchIndexStatus: vi.fn() }));
const readStatus = vi.mocked(getSearchIndexStatus);
const finished: SearchIndexStatus = {
  crawlerRunning: false, currentRoomId: null, indexedEncryptedRooms: 6, totalEncryptedRooms: 10,
  roomBreakdown: [],
  deferredEvents: 19, errorCount: 0, historyLimitedRooms: 4, historyWindowDays: 90,
  lastError: null, lastIndexedTimestamp: null, pendingCheckpoints: 0, requestLimitedRooms: 0,
  rebuildJob: { jobId: "job", processedRooms: 1, totalRooms: 1, roomIds: null, state: "completed" },
};
function Probe({ clientId = "first", enabled = true }: { clientId?: string; enabled?: boolean }) {
  const { status, error } = useSearchIndexStatus(clientId, enabled);
  return <output>{status?.indexedEncryptedRooms}:{status?.deferredEvents}:{error}</output>;
}
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  readStatus.mockReset().mockResolvedValue(finished);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
  vi.useRealTimers();
});

it("refreshes searchable and deferred counts after both crawler and job have stopped", async () => {
  await act(async () => { root.render(<Probe />); });
  expect(container.textContent).toBe("6:19:");
  readStatus.mockResolvedValue({ ...finished, indexedEncryptedRooms: 7, deferredEvents: 16 });
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  expect(container.textContent).toBe("7:16:");
  expect(readStatus).toHaveBeenCalledTimes(2);
});

it("stops reading when diagnostics are disabled or closed", async () => {
  await act(async () => { root.render(<Probe />); });
  await act(async () => { root.render(<Probe enabled={false} />); });
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect(readStatus).toHaveBeenCalledTimes(1);
  expect(container.textContent).toBe("::");
  await act(async () => { root.render(<Probe />); });
  await act(async () => { root.render(null); });
  await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
  expect(readStatus).toHaveBeenCalledTimes(2);
});

it("does not show a previous account's delayed response after switching accounts", async () => {
  let resolvePrevious!: (value: SearchIndexStatus) => void;
  readStatus.mockImplementationOnce(() => new Promise((resolve) => { resolvePrevious = resolve; }));
  await act(async () => { root.render(<Probe />); });
  readStatus.mockResolvedValue({ ...finished, indexedEncryptedRooms: 2, deferredEvents: 0 });
  await act(async () => { root.render(<Probe clientId="second" />); });
  await act(async () => { resolvePrevious(finished); });
  expect(container.textContent).toBe("2:0:");
  expect(readStatus).toHaveBeenLastCalledWith("second");
});
