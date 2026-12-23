import { describe, expect, it, vi } from "vitest";
import { addSpaceChildrenBatch } from "./add-space-children-batch";

describe("addSpaceChildrenBatch", () => {
  it("retains only failed Alice and Bob candidates after partial success", async () => {
    const addChild = vi.fn(async (childId: string) => {
      if (childId === "!bob:example.org") {
        throw new Error("Bob could not be linked");
      }
    });

    const result = await addSpaceChildrenBatch(
      ["!alice:example.org", "!bob:example.org"],
      addChild,
    );

    expect(result.successfulIds).toEqual(["!alice:example.org"]);
    expect([...result.failures]).toEqual([
      ["!bob:example.org", "Bob could not be linked"],
    ]);
  });
});
