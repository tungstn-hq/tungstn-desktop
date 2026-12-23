// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { RoomSummary, SearchIndexStatus } from "@/core/types";
import { SearchIndexSummary } from "./account-search-index-summary";

const status: SearchIndexStatus = {
  crawlerRunning: false, currentRoomId: null, indexedEncryptedRooms: 6, totalEncryptedRooms: 10,
  roomBreakdown: [
    { kind: "direct", searchableRooms: 3, deferredEvents: 2 },
    { kind: "invite", searchableRooms: 2, deferredEvents: 5 },
    { kind: "public", searchableRooms: 1, deferredEvents: 12 },
    { kind: "unknown", searchableRooms: 0, deferredEvents: 0 },
  ],
  deferredEvents: 19, errorCount: 0, historyLimitedRooms: 4, historyWindowDays: 90,
  lastError: null, lastIndexedTimestamp: null, pendingCheckpoints: 0, requestLimitedRooms: 0,
  rebuildJob: { jobId: "job", processedRooms: 1, totalRooms: 1, roomIds: ["!coffee:example.org"], state: "completed" },
};
const rooms = [{ room_id: "!coffee:example.org", display_name: "Coffee room" }] as RoomSummary[];
let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
});

it("separates a completed one-room job from searchable rooms and undecrypted messages", async () => {
  await act(async () => { root.render(<SearchIndexSummary status={status} rooms={rooms} />); });
  expect(container.textContent).toContain("No history indexing running");
  expect(container.textContent).toContain("Rooms with searchable messages6");
  expect(container.textContent).toContain("Messages waiting for decryption19");
  expect(container.textContent).toContain("Last indexing job");
  expect(container.textContent).toContain("Coffee room");
  expect(container.textContent).toContain("1 of 1 rooms processed in this job");
  expect(container.textContent).not.toContain("100%");
  expect(container.textContent).not.toContain("6 / 10");
  expect(container.querySelector("progress")).toBeNull();
});

it("splits encrypted search counts without calling every group room public", async () => {
  await act(async () => { root.render(<SearchIndexSummary status={status} rooms={rooms} />); });
  const rows = Array.from(container.querySelectorAll("tbody tr:not([aria-hidden])"))
    .map((row) => Array.from(row.querySelectorAll("th, td")).map((cell) => cell.textContent));
  expect(rows).toEqual([
    ["Direct chats", "3", "2"],
    ["Invite-only rooms", "2", "5"],
    ["Public rooms", "1", "12"],
  ]);
  expect(container.textContent).toContain("Unencrypted rooms use server search");
  expect(container.textContent).toContain("can include more than two people");
});

it("keeps rooms with missing metadata visible in the breakdown", async () => {
  await act(async () => {
    root.render(<SearchIndexSummary status={{ ...status, roomBreakdown: [
      { kind: "unknown", searchableRooms: 1, deferredEvents: 2 },
    ] }} rooms={rooms} />);
  });
  expect(container.querySelector("tbody tr:not([aria-hidden])")?.textContent).toBe("Unknown12");
  expect(container.textContent).toContain("missing or unrecognized metadata");
});

it("shows other Matrix join rules when they have searchable or undecrypted messages", async () => {
  await act(async () => {
    root.render(<SearchIndexSummary status={{ ...status, roomBreakdown: [
      { kind: "restricted", searchableRooms: 2, deferredEvents: 0 },
      { kind: "knock", searchableRooms: 0, deferredEvents: 3 },
      { kind: "knock_restricted", searchableRooms: 1, deferredEvents: 4 },
      { kind: "private", searchableRooms: 0, deferredEvents: 0 },
      { kind: "unknown", searchableRooms: 0, deferredEvents: 0 },
    ] }} rooms={rooms} />);
  });
  const rows = Array.from(container.querySelectorAll("tbody tr:not([aria-hidden])"))
    .map((row) => Array.from(row.querySelectorAll("th, td")).map((cell) => cell.textContent));
  expect(rows).toEqual([
    ["Restricted rooms", "2", "0"],
    ["Knock rooms", "0", "3"],
    ["Knock-restricted rooms", "1", "4"],
  ]);
});

it("shows room progress only for the active job and names the room being indexed", async () => {
  const active: SearchIndexStatus = {
    ...status, currentRoomId: rooms[0]!.room_id,
    rebuildJob: { ...status.rebuildJob!, state: "running", processedRooms: 3, totalRooms: 10, roomIds: null },
  };
  await act(async () => { root.render(<SearchIndexSummary status={active} rooms={rooms} />); });
  expect(container.textContent).toContain("Indexing history");
  expect(container.textContent).toContain("Current indexing job");
  expect(container.textContent).toContain("3 of 10 rooms processed in this job");
  expect(container.textContent).toContain("All encrypted rooms");
  const progress = container.querySelector("progress");
  expect(progress?.getAttribute("aria-label")).toBe("Current job room progress");
  expect(progress?.value).toBe(3);
  expect(progress?.max).toBe(10);
});

it("keeps paused history visible even after a different job completed", async () => {
  await act(async () => {
    root.render(<SearchIndexSummary status={{ ...status, requestLimitedRooms: 1 }} rooms={rooms} />);
  });
  expect(container.textContent).toContain("History indexing paused");
  expect(container.textContent).toContain("Some room history has not been checked");
  expect(container.querySelector("progress")).toBeNull();
});
