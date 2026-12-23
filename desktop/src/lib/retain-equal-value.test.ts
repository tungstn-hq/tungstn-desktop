import { describe, expect, it } from "vitest";
import { retainEqualValue } from "./retain-equal-value";

describe("retainEqualValue", () => {
  it("reuses an equal JSON-shaped tree", () => {
    const previous = [{ id: "one", nested: { enabled: true } }];
    const retained = retainEqualValue(previous, [
      { id: "one", nested: { enabled: true } },
    ]);

    expect(retained).toBe(previous);
  });

  it("retains equal descendants when one entry changes", () => {
    const previous = [
      { id: "one", unread: 0 },
      { id: "two", unread: 0 },
    ];
    const retained = retainEqualValue(previous, [
      { id: "one", unread: 0 },
      { id: "two", unread: 1 },
    ]);

    expect(retained).not.toBe(previous);
    expect(retained[0]).toBe(previous[0]);
    expect(retained[1]).not.toBe(previous[1]);
  });
});
