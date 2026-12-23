import { afterEach, describe, expect, it, vi } from "vitest";
import type { QrLoginAttempt, QrLoginOutcome } from "@/generated/bindings";
import { QrLoginReviewController } from "./qr-login-review";
import { claimLiveQrLogin, handoffQrLogin, onQrLoginHandoff } from "./qr-login-handoff";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function finished(id: string, outcome: QrLoginOutcome = {
  result: { Ok: "Cancelled" }, local_cleanup_pending: false, sync_started: false,
}): QrLoginAttempt {
  return { attempt_id: id, progress: { stage: "finished", outcome } };
}

async function flush() { await Promise.resolve(); await Promise.resolve(); }

afterEach(() => { vi.useRealTimers(); });

describe("retained QR result review", () => {
  it("respects live ownership and refreshes a handoff that arrives during an older read", async () => {
    claimLiveQrLogin("live");
    const stale = deferred<QrLoginAttempt[]>();
    const list = vi.fn().mockResolvedValueOnce([finished("live")])
      .mockReturnValueOnce(stale.promise).mockResolvedValue([finished("live")]);
    const release = vi.fn();
    const controller = new QrLoginReviewController({ list, release });
    const unsubscribe = onQrLoginHandoff(controller.refreshAfterHandoff);
    controller.start();
    await flush();
    expect(controller.getSnapshot().reviews).toEqual([]);
    await controller.acknowledge("live");
    expect(release).not.toHaveBeenCalled();
    const pending = controller.refresh();
    handoffQrLogin("live");
    stale.resolve([]);
    await pending;
    await flush();
    expect(controller.getSnapshot().reviews.map((review) => review.id)).toEqual(["live"]);
    expect(list).toHaveBeenCalledTimes(3);
    unsubscribe();
    controller.stop();
  });

  it("polls cancellation through completion and releases only after explicit acknowledgement", async () => {
    vi.useFakeTimers();
    const list = vi.fn().mockResolvedValueOnce([{ attempt_id: "one", progress: { stage: "cancelling" } }])
      .mockResolvedValue([finished("one")]);
    const release = vi.fn().mockResolvedValue(undefined);
    const controller = new QrLoginReviewController({ list, release });
    controller.start();
    await flush();
    await controller.acknowledge("one");
    expect(release).not.toHaveBeenCalled();
    expect(controller.getSnapshot().reviews[0]?.status).toBe("cancelling");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(controller.getSnapshot().reviews[0]?.status).toBe("cancelled");
    expect(release).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(list).toHaveBeenCalledTimes(2);
    await controller.acknowledge("one");
    expect(release).toHaveBeenCalledWith("one");
    expect(controller.getSnapshot().reviews).toEqual([]);
    controller.stop();
  });

  it("projects simultaneous remote and local cleanup failures without retaining unexpected fields", async () => {
    const attempt = finished("one", {
      result: { Ok: { SsoCleanupFailed: { user_id: "@alice:example.org", device_id: "UNUSED" } } },
      local_cleanup_pending: true,
    });
    Object.assign(attempt.progress, { user_code: "SENSITIVE", bytes: [0, 255] });
    const controller = new QrLoginReviewController({ list: async () => [attempt], release: vi.fn() });
    controller.start();
    await flush();
    expect(controller.getSnapshot().reviews).toEqual([{
      id: "one", status: "failed", localCleanupPending: true,
      remoteCleanup: { userId: "@alice:example.org", deviceId: "UNUSED" },
    }]);
    controller.stop();
  });

  it("treats history as history and missing cleanup metadata conservatively", async () => {
    const controller = new QrLoginReviewController({ list: async () => [finished("one", {
      result: { Ok: { Success: { client_id: "old-account" } } }, sync_started: true,
    })], release: vi.fn() });
    controller.start();
    await flush();
    expect(controller.getSnapshot().reviews).toEqual([{
      id: "one", status: "signed_in", localCleanupPending: true, remoteCleanup: null,
    }]);
    expect(JSON.stringify(controller.getSnapshot())).not.toContain("old-account");
    controller.stop();
  });

  it("leaves current-document QR authority and all sensitive active payloads with the live flow", async () => {
    const list = async (): Promise<QrLoginAttempt[]> => [
      { attempt_id: "qr", progress: { stage: "showing_qr", bytes: [0, 255] } },
      { attempt_id: "approval", progress: { stage: "waiting_for_approval", user_code: "SENSITIVE" } },
      { attempt_id: "unknown", progress: { stage: "unknown" } },
    ];
    const release = vi.fn();
    const controller = new QrLoginReviewController({ list, release });
    controller.start();
    await flush();
    expect(controller.getSnapshot().reviews).toEqual([]);
    expect(release).not.toHaveBeenCalled();
    controller.stop();
  });

  it.each([
    { result: { Err: "future_failure" } },
    { result: { Ok: { FutureSuccess: { client_id: "id" } } } },
    { result: { Ok: { Error: {} } } },
    { result: { Ok: { Success: { client_id: null } } } },
    { result: { Ok: "Cancelled", Err: "protocol" } },
    {},
  ])("does not infer successful cleanup from malformed or future outcomes: %j", async (outcome) => {
    const controller = new QrLoginReviewController({ list: async () => [finished("one", outcome as QrLoginOutcome)], release: vi.fn() });
    controller.start();
    await flush();
    expect(controller.getSnapshot().reviews[0]).toMatchObject({
      status: "unknown", localCleanupPending: true, remoteCleanup: "unknown",
    });
    controller.stop();
  });

  it("retains a failed release for retry and coalesces duplicate acknowledgement and refresh", async () => {
    const pending = deferred<void>();
    const list = vi.fn().mockResolvedValue([finished("one"), finished("two")]);
    const release = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
    const controller = new QrLoginReviewController({ list, release });
    controller.start();
    await flush();
    const first = controller.acknowledge("one");
    await controller.acknowledge("one");
    await controller.refresh();
    expect(release).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledTimes(1);
    pending.reject(new Error("SENSITIVE"));
    await first;
    expect(controller.getSnapshot().error).toBe("release");
    expect(controller.getSnapshot().reviews).toHaveLength(2);
    expect(JSON.stringify(controller.getSnapshot())).not.toContain("SENSITIVE");
    await controller.acknowledge("one");
    expect(controller.getSnapshot().reviews.map((entry) => entry.id)).toEqual(["two"]);
    controller.stop();
  });

  it("retains outcomes after a failed or malformed list, without using raw errors", async () => {
    const list = vi.fn().mockResolvedValueOnce([finished("one")])
      .mockRejectedValueOnce(new Error("SENSITIVE"))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce([finished("one"), finished("one")]);
    const controller = new QrLoginReviewController({ list, release: vi.fn() });
    controller.start();
    await flush();
    for (let i = 0; i < 3; i += 1) {
      await controller.refresh();
      expect(controller.getSnapshot().reviews).toHaveLength(1);
      expect(controller.getSnapshot().error).toBe("check");
    }
    expect(JSON.stringify(controller.getSnapshot())).not.toContain("SENSITIVE");
    controller.stop();
  });

  it("ignores a delayed old document list after stop and a fresh start", async () => {
    const old = deferred<QrLoginAttempt[]>();
    const list = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce([finished("new")]);
    const controller = new QrLoginReviewController({ list, release: vi.fn() });
    controller.start();
    controller.stop();
    controller.start();
    await flush();
    old.resolve([finished("old")]);
    await flush();
    expect(controller.getSnapshot().reviews.map((entry) => entry.id)).toEqual(["new"]);
    controller.stop();
  });

  it("ignores late release completion after hiding and rechecking", async () => {
    const pending = deferred<void>();
    const list = vi.fn().mockResolvedValueOnce([finished("one")]).mockResolvedValueOnce([finished("two")]);
    const release = vi.fn().mockReturnValue(pending.promise);
    const controller = new QrLoginReviewController({ list, release });
    controller.start();
    await flush();
    const acknowledgement = controller.acknowledge("one");
    controller.stop();
    controller.start();
    await flush();
    pending.resolve();
    await acknowledgement;
    expect(controller.getSnapshot().reviews.map((entry) => entry.id)).toEqual(["two"]);
    controller.stop();
  });

  it.each(["check", "release"] as const)("ignores a stale %s rejection while a new document is checking", async (operation) => {
    const old = deferred<never>();
    const current = deferred<QrLoginAttempt[]>();
    const list = vi.fn().mockReturnValueOnce(operation === "check" ? old.promise : Promise.resolve([finished("old")]))
      .mockReturnValueOnce(current.promise);
    const controller = new QrLoginReviewController({ list, release: () => old.promise });
    controller.start();
    await flush();
    const acknowledgement = operation === "release" ? controller.acknowledge("old") : Promise.resolve();
    controller.stop();
    controller.start();
    old.reject(new Error("STALE-SENSITIVE-ERROR"));
    await acknowledgement;
    await flush();
    expect(controller.getSnapshot()).toEqual({ reviews: [], busy: true, error: null });
    current.resolve([finished("new")]);
    await flush();
    expect(controller.getSnapshot()).toMatchObject({ busy: false, error: null, reviews: [{ id: "new" }] });
    controller.stop();
  });

  it("clears ephemeral state and polling on stop without acknowledging anything", async () => {
    vi.useFakeTimers();
    const list = vi.fn().mockResolvedValue([{ attempt_id: "one", progress: { stage: "cancelling" } }]);
    const release = vi.fn();
    const controller = new QrLoginReviewController({ list, release });
    controller.start();
    await flush();
    controller.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(list).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(controller.getSnapshot()).toEqual({ reviews: [], busy: false, error: null });
  });
});
