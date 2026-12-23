import { describe, expect, it } from "vitest";
import { parseMacosWindowIdentities } from "./macos-window-identities";

describe("macOS window inventory", () => {
  it("retains the owning process when an application has no bundle ID", () => {
    expect([...parseMacosWindowIdentities(JSON.stringify({
      12: { processId: 321, bundleId: "com.example.app" },
      13: { processId: 322, bundleId: null },
    }))]).toEqual([
      [12, { processId: 321, bundleId: "com.example.app" }],
      [13, { processId: 322, bundleId: null }],
    ]);
  });

  it("rejects malformed and out-of-range native identities", () => {
    expect(parseMacosWindowIdentities(JSON.stringify({
      0: { processId: 1 },
      1: { processId: 0 },
      2: { processId: 0x8000_0000 },
      3: { processId: 1.5 },
      4: null,
      "5x": { processId: 1 },
      "4294967296": { processId: 1 },
    })).size).toBe(0);
    expect(parseMacosWindowIdentities("null").size).toBe(0);
    expect(parseMacosWindowIdentities("[]").size).toBe(0);
    expect(() => parseMacosWindowIdentities("truncated")).toThrow();
  });
});
