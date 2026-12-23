import type { MemberInfo } from "@/core/types";
import { describe, expect, it } from "vitest";
import {
  computeGrid,
  findMember,
  gridTilePosition,
} from "./voice-room-participant-model";

describe("findMember", () => {
  it("resolves an anonymized LiveKit identity through the MatrixRTC mapping", () => {
    const alice = {
      user_id: "@alice:example.org",
      display_name: "Alice",
    } as MemberInfo;

    expect(
      findMember(
        "anonymized-livekit-identity",
        [alice],
        { "anonymized-livekit-identity": alice.user_id },
      ),
    ).toBe(alice);
  });
});

describe("computeGrid", () => {
  it("stacks two tiles in a portrait voice pane", () => {
    expect(computeGrid(2, { width: 500, height: 900 })).toEqual({ cols: 1, rows: 2 });
  });

  it("places two tiles side by side in a wide voice pane", () => {
    expect(computeGrid(2, { width: 1_600, height: 700 })).toEqual({ cols: 2, rows: 1 });
  });

  it("uses a centered two-by-two arrangement for three tiles on a landscape stage", () => {
    expect(computeGrid(3, { width: 1_920, height: 1_080 })).toEqual({ cols: 2, rows: 2 });
  });

  it("uses a single column when it preserves more video area in a narrow pane", () => {
    expect(computeGrid(4, { width: 500, height: 900 })).toEqual({ cols: 1, rows: 4 });
  });

  it("falls back to a stable count-based grid before the pane is measured", () => {
    expect(computeGrid(6, { width: 0, height: 0 })).toEqual({ cols: 3, rows: 2 });
  });
});

describe("gridTilePosition", () => {
  it("centers an incomplete final row on half-column tracks", () => {
    expect(gridTilePosition(0, 3, 2)).toEqual({ columnStart: 1, row: 1 });
    expect(gridTilePosition(1, 3, 2)).toEqual({ columnStart: 3, row: 1 });
    expect(gridTilePosition(2, 3, 2)).toEqual({ columnStart: 2, row: 2 });
  });
});
