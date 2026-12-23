import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QrLoginProgress } from "@/generated/bindings";
import { QrLoginFlowController } from "./qr-login-flow";
import { onQrLoginHandoff, ownsLiveQrLogin } from "./qr-login-handoff";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const transport = {
  begin: vi.fn(), status: vi.fn(), submit: vi.fn(), cancel: vi.fn(), continueAccount: vi.fn(),
};
let controller: QrLoginFlowController;
const showing: QrLoginProgress = { stage: "showing_qr", bytes: [0, 127, 128, 255] };
const finished: QrLoginProgress = { stage: "finished", outcome: {
  result: { Ok: { Success: { client_id: "historical-account" } } },
  local_cleanup_pending: false, sync_started: true,
} };

beforeEach(() => {
  vi.useFakeTimers();
  transport.begin.mockReset().mockResolvedValue("one");
  transport.status.mockReset().mockResolvedValue(showing);
  transport.submit.mockReset().mockResolvedValue(undefined);
  transport.cancel.mockReset().mockResolvedValue(undefined);
  transport.continueAccount.mockReset().mockResolvedValue("unavailable");
  controller = new QrLoginFlowController(transport);
  controller.activate();
});

afterEach(() => { controller.stop(); vi.useRealTimers(); });

describe("active QR presentation", () => {
  it("keeps the live claim while checking continuation and retries a failed check without signing in again", async () => {
    transport.status.mockResolvedValue(finished);
    const continuation = deferred<"continued">();
    transport.continueAccount.mockReturnValueOnce(continuation.promise).mockResolvedValueOnce("continued");
    const pending = controller.begin("https://relay.example.org");
    await vi.waitFor(() => expect(controller.getSnapshot().view.stage).toBe("continuing"));
    expect(ownsLiveQrLogin("one")).toBe(true);
    continuation.reject(new Error("SENSITIVE"));
    await pending;
    expect(controller.getSnapshot()).toEqual({ view: { stage: "continue_failed" }, error: "continuation" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(transport.status).toHaveBeenCalledOnce();
    await Promise.all([controller.retryContinuation(), controller.retryContinuation()]);
    expect(transport.continueAccount).toHaveBeenCalledTimes(2);
    expect(transport.begin).toHaveBeenCalledOnce();
    expect(controller.getSnapshot().view.stage).toBe("continued");
    expect(ownsLiveQrLogin("one")).toBe(false);
  });

  it("cannot continue after cancellation while a successful result is being reconciled", async () => {
    transport.status.mockResolvedValue(finished);
    const continuation = deferred<"continued">();
    transport.continueAccount.mockReturnValueOnce(continuation.promise);
    const pending = controller.begin("https://relay.example.org");
    await vi.waitFor(() => expect(controller.getSnapshot().view.stage).toBe("continuing"));
    controller.stop();
    continuation.resolve("continued");
    await pending;
    expect(controller.getSnapshot().view.stage).toBe("closed");
    expect(ownsLiveQrLogin("one")).toBe(false);
    expect(transport.cancel).toHaveBeenCalledExactlyOnceWith("one");
  });

  it("follows SDK progress and checks exact-attempt continuation before handing an unavailable account to review", async () => {
    const handoff = vi.fn();
    const unsubscribe = onQrLoginHandoff(handoff);
    transport.status.mockResolvedValueOnce(showing)
      .mockResolvedValueOnce({ stage: "confirm_code" })
      .mockResolvedValueOnce({ stage: "waiting_for_approval", user_code: "SYNTHETIC-APPROVAL" })
      .mockResolvedValueOnce({ stage: "receiving_secrets" })
      .mockResolvedValueOnce(finished);
    await controller.begin("https://relay.example.org");
    expect(controller.getSnapshot().view.stage).toBe("showing_qr");
    expect(ownsLiveQrLogin("one")).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getSnapshot().view).toEqual({ stage: "confirm_code" });
    await controller.submitCode("00");
    expect(transport.submit).toHaveBeenCalledWith("one", 0);
    expect(controller.getSnapshot().view).toEqual({ stage: "waiting_for_approval", userCode: "SYNTHETIC-APPROVAL" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getSnapshot().view).toEqual({ stage: "receiving_secrets" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getSnapshot()).toEqual({ view: { stage: "unavailable" }, error: null });
    expect(transport.continueAccount).toHaveBeenCalledExactlyOnceWith("one");
    expect(ownsLiveQrLogin("one")).toBe(false);
    expect(handoff).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(transport.status).toHaveBeenCalledTimes(5);
    expect(transport.cancel).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("coalesces begin and cancels a late attempt after leaving", async () => {
    const begin = deferred<string>();
    transport.begin.mockReturnValueOnce(begin.promise);
    const pending = controller.begin("https://relay.example.org");
    await controller.begin("https://relay.example.org");
    controller.stop();
    begin.resolve("late");
    await pending;
    expect(transport.begin).toHaveBeenCalledOnce();
    expect(transport.cancel).toHaveBeenCalledWith("late");
    expect(transport.status).not.toHaveBeenCalled();
    expect(controller.getSnapshot().view.stage).toBe("closed");
  });

  it("ignores status from the preceding lifetime after a new activation", async () => {
    const status = deferred<QrLoginProgress>();
    transport.status.mockReturnValueOnce(status.promise).mockResolvedValue({ stage: "confirm_code" });
    const first = controller.begin("https://relay.example.org");
    await Promise.resolve();
    controller.stop();
    controller.activate();
    transport.begin.mockResolvedValueOnce("two");
    await controller.begin("https://relay.example.org");
    status.resolve(showing);
    await first;
    expect(controller.getSnapshot().view).toEqual({ stage: "confirm_code" });
    expect(transport.cancel).toHaveBeenCalledWith("one");
  });

  it("clears the QR after status failure and retries only the read", async () => {
    await controller.begin("https://relay.example.org");
    transport.status.mockRejectedValueOnce(new Error("SENSITIVE-ERROR"));
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getSnapshot()).toEqual({ view: { stage: "paused" }, error: "check" });
    await vi.advanceTimersByTimeAsync(5000);
    expect(transport.status).toHaveBeenCalledTimes(2);
    await controller.refresh();
    expect(controller.getSnapshot().view.stage).toBe("showing_qr");
    expect(transport.begin).toHaveBeenCalledOnce();
  });

  it.each(["", "1", "123", " 00", "00 ", "1e1", "０１", "xx"])("rejects invalid check input %j without sending or echoing it", async (code) => {
    transport.status.mockResolvedValue({ stage: "confirm_code" });
    await controller.begin("https://relay.example.org");
    await controller.submitCode(code);
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getSnapshot()).toEqual({ view: { stage: "confirm_code" }, error: "invalid_code" });
    expect(transport.submit).not.toHaveBeenCalled();
    await controller.submitCode("09");
    expect(transport.submit).toHaveBeenCalledWith("one", 9);
  });

  it("never resends after an ambiguous submission failure, including stale challenge polls", async () => {
    const submitted = deferred<void>();
    transport.submit.mockReturnValueOnce(submitted.promise);
    transport.status.mockResolvedValue({ stage: "confirm_code" });
    await controller.begin("https://relay.example.org");
    const pending = controller.submitCode("99");
    await controller.submitCode("99");
    submitted.reject(new Error("SENSITIVE-ERROR"));
    await pending;
    await vi.advanceTimersByTimeAsync(3000);
    await controller.submitCode("12");
    expect(transport.submit).toHaveBeenCalledOnce();
    expect(controller.getSnapshot()).toEqual({ view: { stage: "submitted" }, error: "code" });
    transport.status.mockResolvedValue({ stage: "receiving_secrets" });
    await vi.advanceTimersByTimeAsync(1000);
    expect(controller.getSnapshot()).toEqual({ view: { stage: "receiving_secrets" }, error: null });
  });

  it("ignores a pre-submission status reply while newer approval is pending", async () => {
    const old = deferred<QrLoginProgress>();
    transport.status.mockResolvedValueOnce({ stage: "confirm_code" }).mockReturnValueOnce(old.promise)
      .mockResolvedValue({ stage: "waiting_for_approval", user_code: "SYNTHETIC" });
    await controller.begin("https://relay.example.org");
    const reading = controller.refresh();
    await controller.submitCode("01");
    old.resolve(showing);
    await reading;
    expect(controller.getSnapshot().view).toEqual({ stage: "waiting_for_approval", userCode: "SYNTHETIC" });
  });

  it("cannot revive a cancelled flow from a late submit rejection", async () => {
    const submitted = deferred<void>();
    transport.status.mockResolvedValue({ stage: "confirm_code" });
    transport.submit.mockReturnValueOnce(submitted.promise);
    await controller.begin("https://relay.example.org");
    const pending = controller.submitCode("00");
    controller.stop();
    submitted.reject(new Error("SENSITIVE"));
    await pending;
    expect(controller.getSnapshot()).toEqual({ view: { stage: "closed" }, error: null });
    expect(transport.status).toHaveBeenCalledOnce();
  });

  it("hands cancellation to review immediately even when its response is delayed or fails", async () => {
    const cancellation = deferred<void>();
    transport.cancel.mockReturnValueOnce(cancellation.promise);
    await controller.begin("https://relay.example.org");
    controller.stop();
    expect(ownsLiveQrLogin("one")).toBe(false);
    expect(controller.getSnapshot()).toEqual({ view: { stage: "closed" }, error: null });
    cancellation.reject(new Error("SENSITIVE"));
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(5000);
    expect(transport.status).toHaveBeenCalledOnce();
  });

  it.each([
    { stage: "unknown" }, { stage: "future" }, { stage: "showing_qr", bytes: [-1, 256] },
    { stage: "waiting_for_approval", user_code: "" }, { stage: "waiting_for_approval", user_code: "\n" }, null,
  ])("withdraws authority for unsupported or malformed progress %j", async (progress) => {
    transport.status.mockResolvedValue(progress);
    await controller.begin("https://relay.example.org");
    expect(transport.cancel).toHaveBeenCalledWith("one");
    expect(controller.getSnapshot()).toEqual({ view: { stage: "closed" }, error: "unsupported_progress" });
    expect(ownsLiveQrLogin("one")).toBe(false);
  });

  it("surfaces a sanitized start failure and lets native reconciliation handle a lost begin reply", async () => {
    transport.begin.mockRejectedValueOnce(new Error("SENSITIVE"));
    await controller.begin("https://relay.example.org");
    expect(controller.getSnapshot()).toEqual({ view: { stage: "idle" }, error: "start" });
    await controller.begin("https://relay.example.org");
    expect(controller.getSnapshot().view.stage).toBe("showing_qr");
  });
});
