// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  animateSettingsScroll,
  cancelSettingsScroll,
  computeSettingsScrollDurationMs,
  isSettingsScrollAnimating,
} from "./settings-smooth-scroll";

describe("settings smooth scroll animator", () => {
  let scroller: HTMLDivElement;
  let scrollTo: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    scroller = document.createElement("div");
    document.body.appendChild(scroller);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => (
      window.setTimeout(() => callback(0), 16)
    ));
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(window.clearTimeout);
    scrollTo = vi.spyOn(scroller, "scrollTo").mockImplementation(function (
      this: HTMLElement,
      options?: ScrollToOptions | number,
    ) {
      if (typeof options === "object") this.scrollTop = options.top ?? 0;
    });
  });

  afterEach(() => {
    cancelSettingsScroll(scroller);
    scroller.remove();
    vi.restoreAllMocks();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("bounds smooth scroll durations cleanly across short and long distances", () => {
    expect(computeSettingsScrollDurationMs(0)).toBe(0);
    expect(computeSettingsScrollDurationMs(1)).toBe(0);
    expect(computeSettingsScrollDurationMs(60)).toBe(150);
    expect(computeSettingsScrollDurationMs(1_600)).toBe(235);
    expect(computeSettingsScrollDurationMs(6_800)).toBe(340);
  });

  it("animates smoothly via instant frames and lands cleanly on the target", () => {
    const onComplete = vi.fn();
    animateSettingsScroll(scroller, () => 2_000, { behavior: "smooth", onComplete });

    expect(isSettingsScrollAnimating(scroller)).toBe(true);
    expect(onComplete).not.toHaveBeenCalled();

    vi.advanceTimersByTime(64);
    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(scroller.scrollTop).toBeLessThan(2_000);
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "instant" }));

    vi.advanceTimersByTime(260);
    expect(isSettingsScrollAnimating(scroller)).toBe(false);
    expect(scroller.scrollTop).toBe(2_000);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("anchors timing to the first painted frame so render stalls do not cause an instant jump", () => {
    const onComplete = vi.fn();
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const frameCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frameCallbacks.push(callback);
      return frameCallbacks.length;
    });

    animateSettingsScroll(scroller, () => 400, { behavior: "smooth", onComplete });

    // Simulate a 250ms React commit/layout stall before the first rAF fires.
    now += 250;
    frameCallbacks.shift()?.(now);
    expect(scroller.scrollTop).toBe(0);
    expect(isSettingsScrollAnimating(scroller)).toBe(true);
    expect(onComplete).not.toHaveBeenCalled();

    // Next frame advances smoothly rather than teleporting to 400.
    now += 16;
    frameCallbacks.shift()?.(now);
    expect(scroller.scrollTop).toBeGreaterThan(0);
    expect(scroller.scrollTop).toBeLessThan(400);

    // Even a 200ms mid-scroll stall is clamped to MAX_FRAME_DELTA_MS so motion stays smooth.
    now += 200;
    frameCallbacks.shift()?.(now);
    expect(scroller.scrollTop).toBeLessThan(400);
    expect(onComplete).not.toHaveBeenCalled();

    while (frameCallbacks.length > 0) {
      now += 16;
      frameCallbacks.shift()?.(now);
    }
    expect(scroller.scrollTop).toBe(400);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("tracks dynamic target layout shifts mid-animation without a second scroll", () => {
    let target = 1_600;
    const onComplete = vi.fn();
    animateSettingsScroll(scroller, () => target, { behavior: "smooth", onComplete });

    vi.advanceTimersByTime(80);
    target = 1_740;
    vi.advanceTimersByTime(220);

    expect(scroller.scrollTop).toBe(1_740);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it.each(["wheel", "pointerdown", "touchstart", "keydown"] as const)(
    "cancels immediately on %s user input",
    (input) => {
      const onComplete = vi.fn();
      animateSettingsScroll(scroller, () => 2_400, { behavior: "smooth", onComplete });
      vi.advanceTimersByTime(48);
      const midTop = scroller.scrollTop;
      expect(midTop).toBeGreaterThan(0);

      const event = input === "wheel"
        ? new WheelEvent("wheel", { deltaY: 120 })
        : input === "keydown"
          ? new KeyboardEvent("keydown", { key: "ArrowDown" })
          : new Event(input);
      scroller.dispatchEvent(event);

      expect(isSettingsScrollAnimating(scroller)).toBe(false);
      vi.advanceTimersByTime(400);
      expect(scroller.scrollTop).toBe(midTop);
      expect(onComplete).not.toHaveBeenCalled();
    },
  );

  it("ignores non-scroll keys and zero-delta wheel events", () => {
    const onComplete = vi.fn();
    animateSettingsScroll(scroller, () => 1_000, { behavior: "smooth", onComplete });
    scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: 0 }));

    expect(isSettingsScrollAnimating(scroller)).toBe(true);
    vi.advanceTimersByTime(300);
    expect(scroller.scrollTop).toBe(1_000);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("cancels prior animations cleanly when a new scroll target supersedes them", () => {
    const firstComplete = vi.fn();
    const secondComplete = vi.fn();
    animateSettingsScroll(scroller, () => 1_200, { behavior: "smooth", onComplete: firstComplete });
    vi.advanceTimersByTime(48);
    animateSettingsScroll(scroller, () => 2_800, { behavior: "smooth", onComplete: secondComplete });

    vi.advanceTimersByTime(350);
    expect(firstComplete).not.toHaveBeenCalled();
    expect(secondComplete).toHaveBeenCalledTimes(1);
    expect(scroller.scrollTop).toBe(2_800);
  });

  it("jumps immediately when reduced motion is enabled or behavior is not smooth", () => {
    const onComplete = vi.fn();
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    animateSettingsScroll(scroller, () => 1_500, { behavior: "smooth", onComplete });

    expect(isSettingsScrollAnimating(scroller)).toBe(false);
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 1_500, behavior: "instant" });
    expect(onComplete).toHaveBeenCalledTimes(1);
  });
});
