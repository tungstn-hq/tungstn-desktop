import { afterEach, describe, expect, it, vi } from "vitest";

const bridgeMocks = vi.hoisted(() => ({
  setPreference: vi.fn(),
}));

vi.mock("@/core/bridge/preferences", () => ({
  setPreference: bridgeMocks.setPreference,
}));

import {
  commitPreference,
  subscribePreferenceCommits,
} from "./preference-commits";

describe("preference commits", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("publishes only after the preference has been persisted", async () => {
    let resolveWrite: (() => void) | undefined;
    bridgeMocks.setPreference.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    const listener = vi.fn();
    const unsubscribe = subscribePreferenceCommits(listener);

    const commit = commitPreference({
      key: "voip.codec",
      storageKey: "accounts.alice.voip.codec",
      value: "vp8",
    });

    expect(bridgeMocks.setPreference).toHaveBeenCalledWith(
      "accounts.alice.voip.codec",
      "vp8",
    );
    expect(listener).not.toHaveBeenCalled();

    if (!resolveWrite) throw new Error("expected a pending preference write");
    resolveWrite();
    await commit;

    expect(listener).toHaveBeenCalledWith({
      key: "voip.codec",
      storageKey: "accounts.alice.voip.codec",
      value: "vp8",
    });
    unsubscribe();
  });

  it("does not publish a rejected preference write", async () => {
    bridgeMocks.setPreference.mockRejectedValueOnce(new Error("write failed"));
    const listener = vi.fn();
    const unsubscribe = subscribePreferenceCommits(listener);

    await expect(
      commitPreference({
        key: "voip.bitrate",
        value: 8_000_000,
      }),
    ).rejects.toThrow("write failed");

    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });
});
