import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAccountReadReceiptType } from "./read-receipt-preference";

const getPreferenceMock = vi.hoisted(() => vi.fn());

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: getPreferenceMock,
}));

describe("resolveAccountReadReceiptType", () => {
  beforeEach(() => {
    getPreferenceMock.mockReset();
  });

  it("returns m.read for explicit true or unset (null) preference", async () => {
    getPreferenceMock.mockResolvedValueOnce(true);
    expect(await resolveAccountReadReceiptType("client-1")).toBe("m.read");

    getPreferenceMock.mockResolvedValueOnce(null);
    expect(await resolveAccountReadReceiptType("client-1")).toBe("m.read");
  });

  it("fails closed to m.read.private for false, non-boolean values, empty clientId, and lookup errors", async () => {
    expect(await resolveAccountReadReceiptType("")).toBe("m.read.private");

    getPreferenceMock.mockResolvedValueOnce(false);
    expect(await resolveAccountReadReceiptType("client-1")).toBe("m.read.private");

    getPreferenceMock.mockResolvedValueOnce("true");
    expect(await resolveAccountReadReceiptType("client-1")).toBe("m.read.private");

    getPreferenceMock.mockResolvedValueOnce(1);
    expect(await resolveAccountReadReceiptType("client-1")).toBe("m.read.private");

    getPreferenceMock.mockRejectedValueOnce(new Error("storage error"));
    expect(await resolveAccountReadReceiptType("client-1")).toBe("m.read.private");
  });
});
