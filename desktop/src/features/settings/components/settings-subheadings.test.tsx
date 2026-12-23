// @vitest-environment happy-dom

import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { User } from "lucide-react";
import { SettingsStickyHeader } from "@/shared/settings-shell";
import { getSettingsCategories, type SettingsSectionId } from "@/features/settings/model/settings-navigation";
import { settings } from "@/features/settings/model/settings-registry";
import { GlobalSettingsLayout } from "./global-settings-layout";
import { SettingsCard } from "./settings-card";
import { SettingsSectionHeader } from "./settings-section-header";
import { useSettingsSubheadings } from "./use-settings-subheadings";
import { useSettingsScrollPadding } from "./use-settings-scroll-padding";

function SettingsFixture({ showExtra = false }: { showExtra?: boolean }) {
  const [activeSection, setActiveSection] = useState<SettingsSectionId>("manage-accounts");
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const { subheadings, activeSubheadingId, scrollToSubheading } = useSettingsSubheadings(
    scrollAreaRef,
    activeSection,
  );
  const scrollEndPadding = useSettingsScrollPadding(scrollAreaRef, contentRef, "account");

  return (
    <GlobalSettingsLayout
      activeCategory="account"
      activeSection={activeSection}
      categories={getSettingsCategories(false)}
      subheadings={subheadings}
      activeSubheadingId={activeSubheadingId}
      onSelectSubheading={scrollToSubheading}
      onClose={() => {}}
      onSearch={() => {}}
      onSelectCategory={() => setActiveSection("manage-accounts")}
      onSelectSection={(_category, section) => setActiveSection(section)}
      scrollAreaRef={scrollAreaRef}
    >
      <div ref={contentRef} data-settings-scroll-content>
        <section data-settings-section-id="manage-accounts">
          <SettingsStickyHeader sectionId="manage-accounts" title="Manage Accounts" icon={User} />
          <SettingsCard setting={settings.account.currentAccounts} description="Current sessions">
            <p>Account details</p>
          </SettingsCard>
          <SettingsCard setting={settings.account.addAccount} description="Another session">
            <p>Login form</p>
          </SettingsCard>
          {showExtra && <SettingsSectionHeader setting={settings.account.sessions} />}
        </section>
        <section data-settings-section-id="profile">
          <SettingsStickyHeader sectionId="profile" title="Profile" icon={User} />
          <SettingsCard setting={settings.account.editProfile} description="Profile details">
            <p>Profile fields</p>
          </SettingsCard>
        </section>
      </div>
      <div style={{ height: scrollEndPadding }} data-settings-scroll-padding />
    </GlobalSettingsLayout>
  );
}

describe("settings subheading navigation", () => {
  let container: HTMLDivElement;
  let root: Root;
  let scrollTo: ReturnType<typeof vi.spyOn>;
  let resize: () => void;
  let contentHeight: number;
  let headingPositions: Record<string, number>;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    contentHeight = 1_200;
    headingPositions = {
      "setting-account.current-accounts": 80,
      "setting-account.add-account": 480,
      "setting-account.sessions": 820,
      "setting-account.edit-profile": 1_000,
    };
    const resizeCallbacks = new Set<ResizeObserverCallback>();
    resize = () => resizeCallbacks.forEach((callback) => callback([], {} as ResizeObserver));
    vi.stubGlobal("ResizeObserver", class {
      constructor(private callback: ResizeObserverCallback) { resizeCallbacks.add(callback); }
      observe() {}
      disconnect() { resizeCallbacks.delete(this.callback); }
    });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => (
      window.setTimeout(() => callback(0), 16)
    ));
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(window.clearTimeout);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-scroll-container")) return new DOMRect(0, 100, 800, 600);
      if (this.hasAttribute("data-settings-section-header")) return new DOMRect(0, 100, 800, 56);
      const id = this.closest<HTMLElement>("[data-setting-id]")?.dataset.settingId ?? "";
      const scrollTop = scroller()?.scrollTop ?? 0;
      if (this.hasAttribute("data-settings-scroll-content")) {
        return new DOMRect(0, 100 - scrollTop, 800, contentHeight);
      }
      return new DOMRect(0, 100 + (headingPositions[id] ?? 0) - scrollTop, 300, 28);
    });
    scrollTo = vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(function (
      this: HTMLElement,
      options?: ScrollToOptions | number,
    ) {
      if (typeof options === "object") this.scrollTop = options.top ?? 0;
      this.dispatchEvent(new Event("scroll"));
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

  it("only shows the current main section's subheadings", async () => {
    await render();
    expect(subheadingLabels()).toEqual(["Current accounts", "Add account"]);
    expect(activeLabel()).toBe("Current accounts");
    expect(container.querySelector('[data-settings-subheadings="manage-accounts"] ul')?.className).toContain("space-y-1");

    await clickSidebar("Profile");
    expect(subheadingLabels()).toEqual(["Edit profile"]);
    expect(container.querySelector('[data-settings-subheadings="manage-accounts"]')).toBeNull();

    await clickSidebar("Manage Accounts");
    expect(subheadingLabels()).toEqual(["Current accounts", "Add account"]);
  });

  it("advances while scrolling as a heading slips behind the sticky header, and reverses", async () => {
    await render();
    await scroll(31);
    expect(activeLabel()).toBe("Current accounts");
    await scroll(33);
    expect(activeLabel()).toBe("Add account");
    await scroll(700);
    expect(activeLabel()).toBe("Add account");
    await scroll(0);
    expect(activeLabel()).toBe("Current accounts");
  });

  it("scrolls a clicked subheading below the sticky header", async () => {
    await render();
    await clickSidebar("Add account");
    await act(async () => vi.advanceTimersByTime(32));
    expect(scroller()?.scrollTop).toBeGreaterThan(0);
    expect(scroller()?.scrollTop).toBeLessThan(408);
    expect(activeLabel()).toBe("Add account");
    await act(async () => vi.advanceTimersByTime(250));
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 408, behavior: "instant" });
    expect(activeLabel()).toBe("Add account");
    await scroll(0);
    expect(activeLabel()).toBe("Current accounts");
  });

  it("selects a clicked subheading even when a short page clamps its scroll destination", async () => {
    await render();
    Object.defineProperty(scroller(), "scrollHeight", { configurable: true, value: 700 });
    await clickSidebar("Add account");
    await act(async () => vi.advanceTimersByTime(250));
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 100, behavior: "instant" });
    expect(activeLabel()).toBe("Add account");
    await scroll(0);
    expect(activeLabel()).toBe("Current accounts");
  });

  it("respects reduced motion when navigating", async () => {
    await render();
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    await clickSidebar("Add account");
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 408, behavior: "instant" });
  });

  it("updates the list when conditional headings are added, translated, or removed", async () => {
    await render();
    await render(true);
    expect(subheadingLabels()).toEqual(["Current accounts", "Add account", "Sessions"]);

    await act(async () => {
      const heading = container.querySelector('[data-setting-id="setting-account.add-account"] h3');
      if (heading) heading.textContent = "Account toevoegen";
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(subheadingLabels()).toContain("Account toevoegen");

    await render(false);
    expect(subheadingLabels()).not.toContain("Sessions");
  });

  it("recalculates the indicator when content changes size without scrolling", async () => {
    await render();
    headingPositions["setting-account.current-accounts"] = 40;
    await scroll(0);
    expect(activeLabel()).toBe("Add account");

    headingPositions["setting-account.current-accounts"] = 80;
    await act(async () => {
      resize();
      vi.advanceTimersByTime(20);
    });
    expect(activeLabel()).toBe("Current accounts");
  });

  it("adds only the trailing space needed to reach the final heading and updates on resize", async () => {
    await render();
    const spacer = container.querySelector<HTMLElement>("[data-settings-scroll-padding]");
    expect(spacer?.style.height).toBe("328px");

    await act(async () => {
      contentHeight = 1_500;
      resize();
      vi.advanceTimersByTime(20);
    });
    expect(spacer?.style.height).toBe("28px");

    await act(async () => {
      Object.defineProperty(scroller(), "clientHeight", { configurable: true, value: 300 });
      resize();
      vi.advanceTimersByTime(20);
    });
    expect(spacer?.style.height).toBe("0px");
  });

  async function render(showExtra = false) {
    await act(async () => {
      root.render(<SettingsFixture showExtra={showExtra} />);
    });
    // React commits the new headings when act completes. Drain observer work
    // afterwards; advancing timers before that commit races MutationObserver.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    Object.defineProperties(scroller(), {
      clientHeight: { configurable: true, value: 600 },
      scrollHeight: { configurable: true, value: 1_600 },
    });
    await act(async () => {
      resize();
      vi.advanceTimersByTime(20);
    });
  }

  function scroller() {
    return container.querySelector<HTMLElement>("[data-scroll-container]");
  }

  async function scroll(top: number) {
    await act(async () => {
      const element = scroller();
      if (element) {
        element.scrollTop = top;
        element.dispatchEvent(new Event("scroll"));
      }
      vi.advanceTimersByTime(20);
    });
  }

  async function clickSidebar(label: string) {
    await act(async () => {
      const button = Array.from(container.querySelectorAll<HTMLButtonElement>(
        "[data-settings-sidebar] button",
      )).find((element) => element.textContent?.trim() === label);
      expect(button).toBeDefined();
      button?.click();
      vi.advanceTimersByTime(20);
    });
  }

  function subheadingLabels() {
    return Array.from(container.querySelectorAll("[data-settings-subheadings] button"))
      .map((element) => element.textContent?.trim());
  }

  function activeLabel() {
    return container.querySelector('[data-settings-subheadings] [aria-current="location"]')
      ?.textContent?.trim();
  }
});
