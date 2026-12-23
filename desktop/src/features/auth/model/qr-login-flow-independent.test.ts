import { afterEach, describe, expect, it, vi } from "vitest";
import type { QrLoginProgress } from "@/generated/bindings";
import { QrLoginFlowController } from "./qr-login-flow";
import { ownsLiveQrLogin } from "./qr-login-handoff";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

afterEach(() => { vi.useRealTimers(); });

describe("independent active QR boundaries", () => {
  it("accepts all 100 two-digit codes once, preserving leading zero semantics", async () => {
    vi.useFakeTimers();
    for (let code = 0; code <= 99; code += 1) {
      const submit = vi.fn().mockResolvedValue(undefined);
      const controller = new QrLoginFlowController({
        begin: async () => `range-${code}`,
        status: async () => ({ stage: "confirm_code" }),
        submit, cancel: async () => {}, continueAccount: async () => "unavailable",
      });
      controller.activate();
      await controller.begin("https://relay.example.org/");
      await controller.submitCode(String(code).padStart(2, "0"));
      await controller.submitCode("00");
      expect(submit).toHaveBeenCalledExactlyOnceWith(`range-${code}`, code);
      controller.stop();
    }
  });

  it("cancels an old begin that resolves after a fresh attempt has claimed ownership", async () => {
    vi.useFakeTimers();
    const old = deferred<string>();
    const begin = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValueOnce("current");
    const cancel = vi.fn().mockResolvedValue(undefined);
    const status = vi.fn().mockResolvedValue({ stage: "waiting_for_approval", user_code: "CURRENT" });
    const controller = new QrLoginFlowController({ begin, cancel, status, submit: vi.fn(), continueAccount: async () => "unavailable" });
    controller.activate();
    const staleBegin = controller.begin("https://relay.example.org/");
    controller.stop();
    controller.activate();
    await controller.begin("https://relay.example.org/");
    old.resolve("old");
    await staleBegin;
    expect(cancel).toHaveBeenCalledExactlyOnceWith("old");
    expect(status).toHaveBeenCalledExactlyOnceWith("current");
    expect(ownsLiveQrLogin("current")).toBe(true);
    expect(ownsLiveQrLogin("old")).toBe(false);
    expect(controller.getSnapshot().view).toEqual({ stage: "waiting_for_approval", userCode: "CURRENT" });
    controller.stop();
  });

  it.each(["resolve", "reject"] as const)("ignores an old submit %s while the fresh attempt awaits its first status", async (completion) => {
    vi.useFakeTimers();
    const old = deferred<void>();
    const current = deferred<QrLoginProgress>();
    const status = vi.fn().mockResolvedValueOnce({ stage: "confirm_code" }).mockReturnValueOnce(current.promise);
    const controller = new QrLoginFlowController({
      begin: vi.fn().mockResolvedValueOnce("old").mockResolvedValueOnce("current"),
      status, submit: () => old.promise, cancel: async () => {}, continueAccount: async () => "unavailable",
    });
    controller.activate();
    await controller.begin("https://relay.example.org/");
    const oldSubmit = controller.submitCode("01");
    controller.stop();
    controller.activate();
    const currentBegin = controller.begin("https://relay.example.org/");
    await Promise.resolve();
    if (completion === "resolve") old.resolve();
    else old.reject(new Error("OLD-SENSITIVE-ERROR"));
    await oldSubmit;
    expect(controller.getSnapshot()).toEqual({ view: { stage: "starting" }, error: null });
    expect(status).toHaveBeenCalledTimes(2);
    current.resolve({ stage: "confirm_code" });
    await currentBegin;
    expect(controller.getSnapshot().view).toEqual({ stage: "confirm_code" });
    controller.stop();
  });
});
