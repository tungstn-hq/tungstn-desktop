// @vitest-environment happy-dom
import { describe, expect, it, vi, beforeEach } from "vitest";
import { getOnlineStatus, subscribeToOnlineStatus } from "./online-status";

describe("getOnlineStatus", () => {
  it("returns true when navigator.onLine is true", () => {
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
    expect(getOnlineStatus()).toBe(true);
  });

  it("returns false when navigator.onLine is false", () => {
    Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
    expect(getOnlineStatus()).toBe(false);
  });
});

describe("subscribeToOnlineStatus", () => {
  beforeEach(() => {
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true });
  });

  it("calls onChange when the offline event fires", () => {
    const onChange = vi.fn();
    const unsubscribe = subscribeToOnlineStatus(onChange);

    window.dispatchEvent(new Event("offline"));
    expect(onChange).toHaveBeenCalledWith(false);

    unsubscribe();
  });

  it("calls onChange when the online event fires", () => {
    const onChange = vi.fn();
    const unsubscribe = subscribeToOnlineStatus(onChange);

    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
    expect(onChange).toHaveBeenLastCalledWith(true);

    unsubscribe();
  });

  it("stops calling onChange after unsubscribe", () => {
    const onChange = vi.fn();
    const unsubscribe = subscribeToOnlineStatus(onChange);
    unsubscribe();

    window.dispatchEvent(new Event("offline"));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("supports multiple independent subscribers", () => {
    const first = vi.fn();
    const second = vi.fn();
    const unsub1 = subscribeToOnlineStatus(first);
    const unsub2 = subscribeToOnlineStatus(second);

    window.dispatchEvent(new Event("offline"));
    expect(first).toHaveBeenCalledWith(false);
    expect(second).toHaveBeenCalledWith(false);

    unsub1();
    window.dispatchEvent(new Event("online"));
    expect(first).toHaveBeenCalledTimes(1); // no new call after unsub
    expect(second).toHaveBeenLastCalledWith(true);

    unsub2();
  });
});
