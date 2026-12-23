// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { NavigationClickQueue } from "../../../electron/navigation-click-queue";
import type { NotificationClickedPayload } from "@/core/types";
import { EventNavigationHost, useNavigationStore } from "@/features/navigation";
import { finishEventPlacement, useEventNavigation } from "@/features/navigation/event-navigation";
import { useClientStore } from "@/stores/client-store";

const mocks = vi.hoisted(() => ({
  click: null as ((payload: NotificationClickedPayload) => void) | null, ack: vi.fn(), resolve: vi.fn(),
}));
vi.mock("@/core/bridge/events", () => ({ onNotificationClicked: (callback: typeof mocks.click) => {
  mocks.click = callback; return () => { mocks.click = null; };
} }));
vi.mock("@/core/platform/notifications", () => ({ acknowledgeNavigation: mocks.ack }));
vi.mock("@/core/bridge/rooms", async (original) => ({
  ...await original<typeof import("@/core/bridge/rooms")>(), resolveEventNavigation: mocks.resolve,
}));
import { useNotificationClickActions } from "./notification-main-sync";
function Host() { useNotificationClickActions(); return <EventNavigationHost />; }

const result = { view: { clientId: "b", roomId: "!room", scope: { kind: "thread", root_event_id: "$B" } },
  eventId: "$target", displayEventId: "$target", via: [] };

it("retains a click from before session restore through first readiness, account remount and renderer reload until placement", async () => {
  useClientStore.setState({ activeClientId: null, clientIds: [], refreshMyProfile: vi.fn() });
  let finish!: (value: typeof result) => void;
  const deferred = new Promise<typeof result>((resolve) => { finish = resolve; });
  mocks.resolve.mockReturnValueOnce(deferred).mockResolvedValue(result);
  const queue = new NavigationClickQueue((target) => mocks.click?.(target));
  mocks.ack.mockReset().mockImplementation((id: string) => queue.acknowledge(id));
  const node = document.createElement("div"); document.body.append(node);
  let root = createRoot(node);
  try {
    queue.enqueue({ clientId: "b", roomId: "!room", eventId: "$target" });
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.ack).not.toHaveBeenCalled();
    useClientStore.setState({ activeClientId: "a", clientIds: ["a", "b"] });
    await act(async () => root.render(<Host />));
    await act(async () => { queue.setReady(true); });
    expect(useClientStore.getState().activeClientId).toBe("b");
    expect(mocks.resolve).toHaveBeenCalledExactlyOnceWith("b", "!room", "$target");
    const remount = async (reload: boolean) => {
      queue.setReady(false);
      await act(async () => root.unmount());
      if (reload) useEventNavigation.setState({ request: null, returning: null });
      root = createRoot(node);
      await act(async () => root.render(<Host />));
      await act(async () => queue.setReady(true));
    };
    await remount(false);
    expect(mocks.resolve).toHaveBeenCalledTimes(1);
    await act(async () => finish(result));
    expect(useEventNavigation.getState().request?.result?.view.scope).toEqual(result.view.scope);
    expect(mocks.ack).not.toHaveBeenCalled();
    await remount(true);
    expect(mocks.resolve).toHaveBeenCalledTimes(2);
    const nav = useNavigationStore.getState();
    await act(async () => nav.settle(nav.revision, nav.pending!.destination));
    expect(mocks.ack).not.toHaveBeenCalled();
    await act(async () => finishEventPlacement(nav.revision));
    expect(mocks.ack).toHaveBeenCalledOnce();
    queue.setReady(false); queue.setReady(true);
    expect(mocks.resolve).toHaveBeenCalledTimes(2);
  } finally { await act(async () => root.unmount()); node.remove(); }
});

it("acknowledges a visible failure and a superseded click once without switching the bound account", async () => {
  useClientStore.setState({ activeClientId: "b", clientIds: ["a", "b"] });
  mocks.ack.mockReset();
  mocks.resolve.mockRejectedValueOnce(new Error("unavailable"));
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  try {
    await act(async () => root.render(<Host />));
    const click = (requestId: string) => mocks.click?.({ requestId, clientId: "b", roomId: "!room", eventId: "$target" });
    await act(async () => click("unavailable"));
    expect(node.querySelector('[role="alert"]')?.textContent).toContain("unavailable for this account");
    expect(node.textContent).not.toContain("Open with a");
    expect(mocks.ack).toHaveBeenCalledExactlyOnceWith("unavailable");
    let finish!: (value: typeof result) => void;
    const deferred = new Promise<typeof result>((resolve) => { finish = resolve; });
    mocks.resolve.mockReturnValueOnce(deferred);
    await act(async () => click("superseded"));
    await act(async () => useNavigationStore.getState().showInbox());
    await act(async () => finish(result));
    expect(mocks.ack.mock.calls).toEqual([["unavailable"], ["superseded"]]);
    expect(useNavigationStore.getState().pending?.destination.kind).toBe("inbox");
  } finally { await act(async () => root.unmount()); node.remove(); }
});
