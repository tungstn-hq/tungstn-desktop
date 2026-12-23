import { describe, expect, it } from "vitest";
import { VoiceJoinAttemptCoordinator } from "./join-attempt-coordinator";

describe("VoiceJoinAttemptCoordinator", () => {
  it("coalesces duplicate requests for the current room", () => {
    const coordinator = new VoiceJoinAttemptCoordinator(() => 10);
    const first = coordinator.begin("client-a", "room-a");
    const duplicate = coordinator.begin("client-a", "room-a");

    expect(first.kind).toBe("started");
    expect(duplicate.kind).toBe("duplicate");
    expect(duplicate.attempt).toBe(first.attempt);
  });

  it("uses last intent wins and rejects stale completion", () => {
    let now = 10;
    const coordinator = new VoiceJoinAttemptCoordinator(() => now++);
    const first = coordinator.begin("client-a", "room-a").attempt;
    const secondResult = coordinator.begin("client-a", "room-b");

    expect(secondResult.kind).toBe("started");
    if (secondResult.kind !== "started") throw new Error("expected started attempt");
    expect(secondResult.superseded).toBe(first);
    expect(first.cancelled).toBe(true);
    expect(coordinator.isCurrent(first)).toBe(false);
    expect(coordinator.isCurrent(secondResult.attempt)).toBe(true);

    coordinator.complete(first);
    expect(coordinator.isCurrent(secondResult.attempt)).toBe(true);
  });

  it("cancels the visible attempt immediately", () => {
    const coordinator = new VoiceJoinAttemptCoordinator(() => 10);
    const attempt = coordinator.begin("client-a", "room-a").attempt;

    expect(coordinator.cancelCurrent()).toBe(attempt);
    expect(attempt.cancelled).toBe(true);
    expect(coordinator.getCurrent()).toBeNull();
    expect(coordinator.cancelCurrent()).toBeNull();
  });

  it("creates a new generation after cancellation", () => {
    const coordinator = new VoiceJoinAttemptCoordinator(() => 10);
    const first = coordinator.begin("client-a", "room-a").attempt;
    coordinator.cancelCurrent();
    const second = coordinator.begin("client-a", "room-a").attempt;

    expect(second.attemptId).not.toBe(first.attemptId);
    expect(coordinator.isCurrent(second)).toBe(true);
  });
});
