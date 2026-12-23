import { describe, expect, it, vi } from "vitest";
import { QuitPreparation, type DraftFlushMode } from "./quit-preparation";

function fixture() {
  const order: string[] = [];
  const commit = vi.fn(() => { order.push("exit"); });
  const flushDrafts = vi.fn(async (mode: DraftFlushMode) => { order.push(mode); return true; });
  const ports = {
    rendererAvailable: vi.fn(() => true), flushDrafts, drain: vi.fn(async () => { order.push("notifications"); }),
    stopCore: vi.fn(async () => { order.push("stop"); }), resumeCore: vi.fn(async () => { order.push("recover"); }),
    finish: vi.fn(async () => { order.push("handoff"); return commit; }), report: vi.fn(),
  };
  return { preparation: new QuitPreparation(ports), ports, commit, order };
}

describe("quit preparation", () => {
  it("coalesces Quit and restart while draining and freezes edits before a single native handoff", async () => {
    const f = fixture();
    let drained!: () => void;
    f.ports.stopCore.mockImplementationOnce(() => new Promise<void>(resolve => { drained = resolve; }));
    const request = f.preparation.request("update");
    expect(f.preparation.request("quit")).toBe(request);
    await vi.waitFor(() => expect(drained).toBeDefined());
    expect(f.preparation.mayCloseWindow).toBe(false);
    expect(f.ports.finish).not.toHaveBeenCalled();
    drained(); await request;
    expect(f.order).toEqual(["flush", "notifications", "freeze", "handoff", "exit"]);
    expect(f.ports.finish).toHaveBeenCalledWith("update");
    await f.preparation.request("ordinary");
    expect(f.commit).toHaveBeenCalledOnce();
  });

  it("allows tray Quit after a renderer crash without installing a ready package", async () => {
    const f = fixture();
    f.ports.rendererAvailable.mockReturnValue(false);
    await f.preparation.request("quit");
    expect(f.ports.flushDrafts).not.toHaveBeenCalled();
    expect(f.ports.finish).toHaveBeenCalledWith("ordinary");
    expect(f.commit).toHaveBeenCalledOnce();
  });

  it("rejects an update if its renderer disappears during preparation", async () => {
    const f = fixture();
    f.ports.rendererAvailable.mockReturnValueOnce(true).mockReturnValue(false);
    await f.preparation.request("update");
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.ports.resumeCore).toHaveBeenCalledOnce();
  });

  it("keeps editing available when the first save fails", async () => {
    const f = fixture();
    f.ports.flushDrafts.mockResolvedValueOnce(false);
    await f.preparation.request("quit");
    expect(f.ports.drain).not.toHaveBeenCalled();
    expect(f.ports.flushDrafts).toHaveBeenLastCalledWith("resume");
    expect(f.preparation.mayCloseWindow).toBe(false);
  });

  it.each(["freeze", "review", "handoff"])("restores the current session after a failed %s and permits retry", async failure => {
    const f = fixture();
    if (failure === "freeze") f.ports.flushDrafts.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    if (failure === "review") f.ports.stopCore.mockRejectedValueOnce(new Error("review"));
    if (failure === "handoff") f.ports.finish.mockRejectedValueOnce(new Error("installer"));
    await f.preparation.request("update");
    expect(f.preparation.mayCloseWindow).toBe(false);
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.ports.resumeCore).toHaveBeenCalledOnce();
    expect(f.ports.flushDrafts).toHaveBeenLastCalledWith("resume");
    expect(f.ports.report).toHaveBeenCalledOnce();
    await f.preparation.request("update");
    expect(f.commit).toHaveBeenCalledOnce();
  });

  it("flushes drafts, drains, stops core, freezes, and finishes with relaunch intent", async () => {
    const f = fixture();
    await f.preparation.request("relaunch");
    expect(f.order).toEqual(["flush", "notifications", "stop", "freeze", "handoff", "exit"]);
    expect(f.ports.finish).toHaveBeenCalledWith("relaunch");
    expect(f.commit).toHaveBeenCalledOnce();
  });

  it("rejects a relaunch if its renderer disappears during preparation instead of silently quitting", async () => {
    const f = fixture();
    f.ports.rendererAvailable.mockReturnValueOnce(true).mockReturnValue(false);
    await f.preparation.request("relaunch");
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.ports.finish).not.toHaveBeenCalled();
    expect(f.ports.resumeCore).toHaveBeenCalledOnce();
    expect(f.ports.report).toHaveBeenCalledOnce();
    expect(f.preparation.mayCloseWindow).toBe(false);
  });
});
