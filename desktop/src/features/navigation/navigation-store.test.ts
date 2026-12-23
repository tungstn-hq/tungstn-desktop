import { beforeEach, describe, expect, it, vi } from "vitest";
import { installNavigation, removeObsoleteHomeStorage, useNavigationStore } from "./navigation-store";

beforeEach(() => {
  localStorage.clear();
  useNavigationStore.setState({ clientId: null, views: {}, entries: [], cursor: -1, pending: null, destination: { kind: "inbox" }, revision: 0, notice: null });
});
describe("navigation intent precedence and persistence", () => {
  it("retains separate per-account views and cancels superseded restoration", () => {
    const navigation = useNavigationStore.getState();
    navigation.activate("a");
    const restore = useNavigationStore.getState().revision;
    navigation.record({ kind: "space", spaceId: "!space" });
    navigation.settle(restore, { kind: "inbox" });
    expect(useNavigationStore.getState().destination).toEqual({ kind: "space", spaceId: "!space" });
    navigation.activate("b");
    navigation.record({ kind: "messages" });
    navigation.activate("a");
    expect(useNavigationStore.getState().pending?.destination).toEqual({ kind: "space", spaceId: "!space" });
    expect(JSON.parse(localStorage.getItem("tungstn-navigation-v1")!).views.b).toEqual({ kind: "messages" });
  });
  it("keeps explicit event targets ahead of startup and installed legacy setter calls", () => {
    const navigation = useNavigationStore.getState();
    navigation.activate("a");
    navigation.request({ kind: "room", roomId: "!room", context: { spaceId: null, otherRooms: true } }, "$event");
    installNavigation(() => navigation.record({ kind: "messages" }));
    expect(useNavigationStore.getState().pending?.eventId).toBe("$event");
    navigation.record({ kind: "otherRooms" });
    expect(useNavigationStore.getState().pending).toBeNull();
  });
  it("removes only obsolete visit storage and tolerates denied persistence", () => {
    localStorage.setItem("tungstn-home", "old visits");
    localStorage.setItem("navigation-room-memory", "section memory");
    removeObsoleteHomeStorage();
    expect(localStorage.getItem("tungstn-home")).toBeNull();
    expect(localStorage.getItem("navigation-room-memory")).toBe("section memory");
    const denied = vi.spyOn(localStorage, "setItem").mockImplementation(() => { throw new Error("denied"); });
    useNavigationStore.getState().activate("a");
    expect(() => useNavigationStore.getState().record({ kind: "messages" })).not.toThrow();
    expect(useNavigationStore.getState().destination).toEqual({ kind: "messages" });
    denied.mockRestore();
  });
  it("applies the startup preference only on launch, preserving views on account switches", () => {
    useNavigationStore.getState().activate("a");
    expect(useNavigationStore.getState().pending?.startup).toBe(true);
    useNavigationStore.getState().activate("b");
    expect(useNavigationStore.getState().pending?.startup).toBe(false);
  });
  it("deduplicates legacy messages visits against canonical inbox visits in history", async () => {
    const navigation = useNavigationStore.getState();
    navigation.activate("a");
    navigation.record({ kind: "messages" });
    await Promise.resolve();
    expect(useNavigationStore.getState().entries.map((entry) => entry.destination.kind)).toEqual(["messages"]);
    navigation.record({ kind: "inbox" });
    await Promise.resolve();
    expect(useNavigationStore.getState().entries.map((entry) => entry.destination.kind)).toEqual(["messages"]);
  });
});
