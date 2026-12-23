// @vitest-environment happy-dom

import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";
import type { SettingsSectionId } from "@/features/settings/model/settings-navigation";
import { useSettingsSectionScroll } from "./use-settings-section-scroll";

const sectionIds = ["notifications", "voice", "shortcuts"] as const;

function ScrollFixture({ onSectionChange }: { onSectionChange: (id: SettingsSectionId) => void }) {
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const { scrollToSectionTarget, releaseSectionTarget } = useSettingsSectionScroll(
    scrollAreaRef, onSectionChange,
  );
  return (
    <>
      {sectionIds.map((id) => (
        <Button key={id} data-navigate={id} onClick={() => {
          const section = scrollAreaRef.current?.querySelector<HTMLElement>(`[data-settings-section-id="${id}"]`);
          if (section) scrollToSectionTarget(id, section, "smooth");
        }}>{id}</Button>
      ))}
      <Button data-subheading onClick={() => {
        releaseSectionTarget();
        scrollAreaRef.current?.scrollTo({ top: 1_608, behavior: "smooth" });
      }}>First voice subheading</Button>
      <div ref={scrollAreaRef} data-scroll-container>
        <div>{sectionIds.map((id) => <section key={id} data-settings-section-id={id} />)}</div>
      </div>
    </>
  );
}

describe("settings main section scrolling", () => {
  let container: HTMLDivElement;
  let root: Root;
  let positions: Record<string, number>;
  let resize: () => void;
  const onSectionChange = vi.fn();
  let scrollTo: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.useFakeTimers();
    onSectionChange.mockClear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    positions = { notifications: 0, voice: 1_600, shortcuts: 2_800 };
    const observers = new Set<ResizeObserverCallback>();
    resize = () => observers.forEach((callback) => callback([], {} as ResizeObserver));
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: ResizeObserverCallback) { observers.add(callback); }
      observe() {}
      disconnect() { observers.delete(this.callback); }
    });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => (
      window.setTimeout(() => callback(0), 16)
    ));
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(window.clearTimeout);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const top = this.dataset.settingsSectionId
        ? (positions[this.dataset.settingsSectionId] ?? 0) - scroller().scrollTop : 0;
      return new DOMRect(0, 40 + top, 800, 600);
    });
    scrollTo = vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (
      this: HTMLElement, options?: ScrollToOptions | number,
    ) {
      if (typeof options === "object") this.scrollTop = options.top ?? 0;
      this.dispatchEvent(new Event("scroll"));
    });
    await act(async () => root.render(<ScrollFixture onSectionChange={onSectionChange} />));
    Object.defineProperties(scroller(), {
      clientHeight: { configurable: true, value: 600 },
      scrollHeight: { configurable: true, value: 3_600 },
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("helps a downward scroll reach a main heading just ahead", async () => {
    await userScroll(1_540);
    expect(scroller().scrollTop).toBe(1_600);
    expect(onSectionChange).toHaveBeenLastCalledWith("voice");
  });

  it("does not pull a downward overshoot back to the main heading", async () => {
    await userScroll(1_660);
    expect(scroller().scrollTop).toBe(1_660);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it.each([1_540, 1_660])("leaves upward scrolling to %i alone", async (top) => {
    await userScroll(2_200);
    await userScroll(top);
    expect(scroller().scrollTop).toBe(top);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("allows free scrolling away from the main heading and through long sections", async () => {
    await click('[data-navigate="voice"]');
    await settle();
    scrollTo.mockClear();
    await userScroll(1_660);
    expect(scroller().scrollTop).toBe(1_660);
    await userScroll(2_200);
    expect(scroller().scrollTop).toBe(2_200);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("re-measures the main heading when content loads during navigation", async () => {
    await click('[data-navigate="voice"]');
    await act(async () => vi.advanceTimersByTime(48));
    expect(scroller().scrollTop).toBeGreaterThan(0);
    expect(scroller().scrollTop).toBeLessThan(1_600);
    positions.voice = 1_690;
    await settle();
    expect(scroller().scrollTop).toBe(1_690);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1_690, behavior: "instant" });
    expect(onSectionChange).toHaveBeenLastCalledWith("voice");
  });

  it("keeps the main heading aligned through later layout changes until the user scrolls", async () => {
    await click('[data-navigate="voice"]');
    await settle();
    await act(async () => {
      positions.voice = 1_550;
      resize();
      vi.advanceTimersByTime(20);
    });
    expect(scroller().scrollTop).toBe(1_550);

    await userScroll(1_900);
    await act(async () => {
      positions.voice = 1_700;
      resize();
      vi.advanceTimersByTime(20);
    });
    expect(scroller().scrollTop).toBe(1_900);
  });

  it.each(["wheel", "keydown", "pointerdown"])("lets %s interrupt a main-section jump", async (input) => {
    await click('[data-navigate="voice"]');
    await act(async () => {
      const event = input === "wheel" ? new WheelEvent("wheel", { deltaY: 300 })
        : input === "keydown" ? new KeyboardEvent("keydown", { key: "PageDown" })
          : new Event("pointerdown");
      scroller().dispatchEvent(event);
      scroller().scrollTop = 2_000;
      scroller().dispatchEvent(new Event("scroll"));
      window.dispatchEvent(new Event("pointerup"));
    });
    await settle();
    expect(scroller().scrollTop).toBe(2_000);
  });

  it("does not snap while dragging the scrollbar", async () => {
    await act(async () => {
      scroller().dispatchEvent(new Event("pointerdown"));
      scroller().scrollTop = 1_540;
      scroller().dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(500);
    });
    expect(scrollTo).not.toHaveBeenCalled();
    await act(async () => window.dispatchEvent(new Event("pointerup")));
    await settle();
    expect(scroller().scrollTop).toBe(1_600);
  });

  it("preserves explicit subheading offsets near a main heading", async () => {
    await click('[data-navigate="shortcuts"]');
    await settle();
    await click("[data-subheading]");
    await settle();
    expect(scroller().scrollTop).toBe(1_608);
    expect(onSectionChange).toHaveBeenLastCalledWith("voice");
  });

  it("honors the latest main-section selection when clicks overlap", async () => {
    await click('[data-navigate="voice"]');
    await click('[data-navigate="shortcuts"]');
    positions.voice = 1_690;
    positions.shortcuts = 2_890;
    await settle();
    expect(scroller().scrollTop).toBe(2_890);
    expect(onSectionChange).toHaveBeenLastCalledWith("shortcuts");
  });

  it("uses instant scrolling for reduced motion despite global smooth-scroll CSS", async () => {
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    await click('[data-navigate="voice"]');
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 1_600, behavior: "instant" });
    await settle();
    expect(onSectionChange).toHaveBeenLastCalledWith("voice");
  });

  function scroller() {
    return container.querySelector<HTMLDivElement>("[data-scroll-container]")!;
  }

  async function click(selector: string) {
    await act(async () => container.querySelector<HTMLButtonElement>(selector)?.click());
  }

  async function settle() {
    await act(async () => vi.advanceTimersByTime(400));
  }

  async function userScroll(top: number) {
    await act(async () => {
      scroller().dispatchEvent(new WheelEvent("wheel", { deltaY: top - scroller().scrollTop }));
      scroller().scrollTop = top;
      scroller().dispatchEvent(new Event("scroll"));
    });
    await settle();
  }
});
