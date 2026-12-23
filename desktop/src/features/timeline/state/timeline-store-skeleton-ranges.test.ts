import { beforeEach, describe, expect, it } from "vitest";
import {
  itemIds,
  setupTimelineStoreTest,
  textEvent,
  timelineFromEvents,
} from "./timeline-store-test-harness";
import { timelineRoomKey, useTimelineStore } from "./timeline-store";

beforeEach(setupTimelineStoreTest);

describe("timeline skeleton ranges", () => {
  it("projects and clears a frontend-only skeleton range", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([
          textEvent("$1", "Synced", "one"),
          textEvent("$2", "Synced", "two"),
        ]),
      },
    });

    const rangeId = useTimelineStore
      .getState()
      .showTimelineSkeletonRange("client-1", "!room:example.com", "before", "scrollbar-drag");

    expect(rangeId).toBe(`${key}:skeleton:before:scrollbar-drag`);
    let timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.window.activeRows[0]?.kind).toBe("skeleton-range");
    expect(timeline?.window.skeletonRanges.get(rangeId!)).toMatchObject({
      id: rangeId,
      direction: "before",
      reason: "scrollbar-drag",
      cursorItemId: "$1",
    });
    expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$1", "$2"]);

    const duplicateRangeId = useTimelineStore
      .getState()
      .showTimelineSkeletonRange("client-1", "!room:example.com", "before", "scrollbar-drag");
    timeline = useTimelineStore.getState().timelines[key];

    expect(duplicateRangeId).toBe(rangeId);
    expect(timeline?.window.activeRows.filter((row) => row.kind === "skeleton-range")).toHaveLength(1);

    useTimelineStore
      .getState()
      .clearTimelineSkeletonRange("client-1", "!room:example.com", rangeId!);

    timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.window.skeletonRanges.size).toBe(0);
    expect(timeline?.window.activeRows.map((row) => row.kind)).toEqual(["item", "item"]);
    expect(timeline?.window.mutationMode).toBe("normal");
  });

  it("stages historical prepends on a held skeleton range until release", () => {
    const key = timelineRoomKey("client-1", "!room:example.com");
    const current = textEvent("$current", "Synced", "current");
    const older = textEvent("$older", "Synced", "older");
    useTimelineStore.setState({
      timelines: {
        [key]: timelineFromEvents([current]),
      },
    });

    const rangeId = useTimelineStore
      .getState()
      .showTimelineSkeletonRange("client-1", "!room:example.com", "before", "scrollbar-drag");
    useTimelineStore.getState().setRoomDomMutationPaused("client-1", "!room:example.com", true);
    useTimelineStore.getState().applyDiffs("client-1", "!room:example.com", [{
      op: "Reset",
      values: [
        { type: "Event", event: older },
        { type: "Event", event: current },
      ],
    }]);

    let timeline = useTimelineStore.getState().timelines[key];
    const stagedRange = timeline?.window.skeletonRanges.get(rangeId!);
    expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$current"]);
    expect(stagedRange?.status).toBe("resolved");
    expect(itemIds(stagedRange?.resolvedItems)).toEqual(["$older"]);

    useTimelineStore.getState().setRoomDomMutationPaused("client-1", "!room:example.com", false);
    useTimelineStore.getState().clearTimelineSkeletonRange("client-1", "!room:example.com", rangeId!);

    timeline = useTimelineStore.getState().timelines[key];
    expect(timeline?.events.map((event) => event.event_or_transaction_id)).toEqual(["$older", "$current"]);
    expect(timeline?.window.skeletonRanges.has(rangeId!)).toBe(false);
    expect(timeline?.window.activeRows.map((row) => row.kind)).toEqual(["item", "item"]);
  });
});
