import { describe, expect, it } from "vitest";
import { colorForSpaceEntityId } from "./space-page";

describe("space page presentation model", () => {
  it("derives a stable color for room and space ids", () => {
    expect(colorForSpaceEntityId("!room:example.org")).toBe(
      colorForSpaceEntityId("!room:example.org"),
    );
    expect(colorForSpaceEntityId("!room:example.org")).toMatch(
      /^#[0-9a-f]{6}$/,
    );
  });
});
