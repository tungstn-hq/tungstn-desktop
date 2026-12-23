// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsPage } from "./settings-page";

vi.mock("@/hooks/use-preference", () => ({
  preferenceKeys: {
    developerMode: "app.developer_mode",
  },
  usePreference: () => ({
    value: false,
    setValue: vi.fn(),
    isLoading: false,
  }),
}));

vi.mock("@/features/settings/components/security-settings", () => ({
  SecuritySettings: () => null,
}));

vi.mock("@/features/settings/sections/account-developer-settings", () => ({
  AccountDeveloperSettingsSection: () => null,
}));

vi.mock("@/features/settings/sections/account-emoticons-settings", () => ({
  AccountEmoticonsSettingsSection: () => null,
}));

vi.mock("@/features/settings/sections/account-soundboard-settings", () => ({
  AccountSoundboardSettingsSection: () => null,
}));

vi.mock("@/features/settings/sections/account-profile-settings", () => ({
  AccountProfileSettingsSection: () => null,
}));

vi.mock("@/features/settings/sections/about-settings", () => ({
  AboutSettingsSection: () => null,
}));

vi.mock("@/features/settings/sections/account-privacy-settings", () => ({
  AccountPrivacySettingsSection: () => null,
}));

vi.mock("@/features/settings/sections/account-settings", () => ({
  AccountSettingsSection: () => null,
}));

vi.mock("@/features/settings/sections/appearance-settings", () => ({
  AppearanceSettingsSection: () =>
    createElement("div", {
      "data-setting-id": "setting-appearance.theme",
      tabIndex: -1,
    }),
}));

vi.mock("@/features/settings/sections/general-settings", () => ({
  GeneralSettingsSection: () => null,
}));

vi.mock("@/features/settings/sections/keyboard-shortcuts-settings", () => ({
  KeyboardShortcutsSettingsSection: () => null,
}));

vi.mock("@/features/settings/sections/notifications-settings", () => ({
  NotificationsSettingsSection: () => null,
}));

vi.mock("@/features/settings/sections/voice-settings", () => ({
  VoiceSettingsSection: () => null,
}));

describe("SettingsPage", () => {
  let container: HTMLDivElement;
  let root: Root;
  let scrollToMock: ReturnType<typeof vi.fn>;
  let scrollToDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
    scrollToMock = vi.fn(function (this: HTMLElement, options?: ScrollToOptions) {
      if (typeof options?.top === "number") {
        this.scrollTop = options.top;
      }
    });
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      value: scrollToMock,
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.clearAllTimers();
    vi.useRealTimers();

    if (scrollToDescriptor) {
      Object.defineProperty(HTMLElement.prototype, "scrollTo", scrollToDescriptor);
    } else {
      delete (HTMLElement.prototype as { scrollTo?: Element["scrollTo"] }).scrollTo;
    }
  });

  it("updates the active section after scrolling settles, including a short final section", async () => {
    await act(async () => {
      root.render(createElement(SettingsPage, {
        onClose: vi.fn(),
        onSearch: vi.fn(),
      }));
    });

    const profileButton = getSidebarButton("Profile");
    const manageAccountsButton = getSidebarButton("Manage Accounts");
    const scroller = container.querySelector<HTMLElement>("[data-scroll-container]");
    const manageAccountsSection = container.querySelector<HTMLElement>(
      '[data-settings-section-id="manage-accounts"]',
    );
    const profileSection = container.querySelector<HTMLElement>(
      '[data-settings-section-id="profile"]',
    );

    expect(profileButton).not.toBeNull();
    expect(manageAccountsButton).not.toBeNull();
    expect(scroller).not.toBeNull();
    expect(manageAccountsSection).not.toBeNull();
    expect(profileSection).not.toBeNull();

    setSectionOffset("manage-accounts", 0);
    setSectionOffset("profile", 600);
    setSectionOffset("privacy", 1_200);
    setSectionOffset("security", 1_800);
    setSectionOffset("emoticons", 2_400);
    setSectionOffset("soundboard", 3_000);

    if (scroller) scroller.scrollTop = 600;

    await act(async () => {
      scroller?.dispatchEvent(new WheelEvent("wheel", { deltaY: 600 }));
      scroller?.dispatchEvent(new Event("scroll", { bubbles: true }));
    });

    expect(manageAccountsButton?.getAttribute("aria-current") === "page").toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(150);
    });

    expect(profileButton?.getAttribute("aria-current") === "page").toBe(true);
    expect(manageAccountsButton?.getAttribute("aria-current") === "page").toBe(false);

    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 3_600 },
      clientHeight: { configurable: true, value: 1_000 },
    });
    if (scroller) scroller.scrollTop = 2_600;
    await act(async () => {
      scroller?.dispatchEvent(new Event("scroll", { bubbles: true }));
      vi.advanceTimersByTime(150);
    });
    expect(getSidebarButton("Soundboard")?.getAttribute("aria-current")).toBe("page");
  });

  it("renders settings section headers as sticky in-flow headers", async () => {
    await act(async () => {
      root.render(createElement(SettingsPage, {
        onClose: vi.fn(),
        onSearch: vi.fn(),
      }));
    });

    const manageAccountsHeader = container.querySelector<HTMLElement>(
      '[data-settings-section-header="manage-accounts"]',
    );
    const profileHeader = container.querySelector<HTMLElement>(
      '[data-settings-section-header="profile"]',
    );
    const layout = container.querySelector<HTMLElement>("[data-settings-layout]");
    const settingsMain = container.querySelector<HTMLElement>("[data-settings-main]");
    const bottomFade = container.querySelector<HTMLElement>("[data-settings-bottom-fade]");
    const sidebarHeader = container.querySelector<HTMLElement>(
      "[data-settings-sidebar-header]",
    );
    const manageAccountsContent = container.querySelector<HTMLElement>(
      '[data-settings-section-content="manage-accounts"]',
    );

    expect(hasClass(layout, "h-full")).toBe(true);
    expect(hasClass(layout, "h-screen")).toBe(false);
    expect(hasClass(layout, "relative")).toBe(true);
    expect(hasClass(settingsMain, "@container/settings-main")).toBe(true);
    expect(hasClass(bottomFade, "h-12")).toBe(true);
    expect(hasClass(bottomFade, "bg-linear-to-b")).toBe(true);
    expect(hasClass(sidebarHeader, "h-14")).toBe(true);
    expect(hasClass(sidebarHeader, "border-b")).toBe(true);
    expect(manageAccountsHeader).not.toBeNull();
    expect(profileHeader).not.toBeNull();
    expect(hasClass(manageAccountsHeader, "sticky")).toBe(true);
    expect(hasClass(manageAccountsHeader, "top-0")).toBe(true);
    expect(hasClass(manageAccountsHeader, "h-14")).toBe(true);
    expect(hasClass(manageAccountsHeader, "border-b")).toBe(true);
    expect(manageAccountsHeader?.firstElementChild?.classList.contains("h-full")).toBe(true);
    expect(manageAccountsHeader?.firstElementChild?.classList.contains("h-14")).toBe(false);
    expect(hasClass(manageAccountsHeader, "px-4")).toBe(false);
    expect(hasClass(manageAccountsHeader, "-mx-6")).toBe(false);
    expect(hasClass(manageAccountsHeader, "max-w-6xl")).toBe(false);
    expect(hasClass(manageAccountsHeader?.firstElementChild ?? null, "max-w-6xl")).toBe(true);
    expect(hasClass(manageAccountsHeader?.firstElementChild ?? null, "w-full")).toBe(true);
    expect(hasClass(manageAccountsHeader?.firstElementChild ?? null, "px-6")).toBe(true);
    const headerIcon = manageAccountsHeader?.firstElementChild?.firstElementChild ?? null;
    expect(hasClass(headerIcon, "lg:-ml-11")).toBe(false);
    expect(hasClass(headerIcon, "@[73.5rem]/settings-main:-ml-11")).toBe(true);
    expect(hasClass(manageAccountsContent, "max-w-6xl")).toBe(true);
    expect(hasClass(manageAccountsContent, "px-6")).toBe(true);
    expect(manageAccountsHeader?.textContent).toContain("Manage Accounts");
    expect(profileHeader?.textContent).toContain("Profile");
  });

  it("opens settings search through the command palette toggle", async () => {
    const onSearch = vi.fn();
    await act(async () => {
      root.render(createElement(SettingsPage, {
        onClose: vi.fn(),
        onSearch,
      }));
    });

    const searchButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search settings"]',
    );
    expect(searchButton).not.toBeNull();

    await act(async () => {
      searchButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(onSearch).toHaveBeenCalledOnce();
  });

  it("can open directly to a requested settings section", async () => {
    await act(async () => {
      root.render(
        createElement(SettingsPage, {
          initialSectionId: "notifications",
          onClose: vi.fn(),
          onSearch: vi.fn(),
        }),
      );
    });

    const notificationsButton = getSidebarButton("Notifications");
    const manageAccountsButton = getSidebarButton("Manage Accounts");

    expect(notificationsButton).not.toBeNull();
    expect(notificationsButton?.getAttribute("aria-current") === "page").toBe(true);
    expect(manageAccountsButton?.getAttribute("aria-current") === "page").toBe(false);
    expect(scrollToMock).toHaveBeenCalled();
  });

  it("moves to a new requested section while mounted", async () => {
    await act(async () => {
      root.render(
        createElement(SettingsPage, {
          initialSectionId: "manage-accounts",
          onClose: vi.fn(),
          onSearch: vi.fn(),
        }),
      );
    });

    await act(async () => {
      root.render(
        createElement(SettingsPage, {
          initialSectionId: "notifications",
          onClose: vi.fn(),
          onSearch: vi.fn(),
        }),
      );
    });

    const notificationsButton = getSidebarButton("Notifications");
    expect(notificationsButton).not.toBeNull();
    expect(notificationsButton?.getAttribute("aria-current") === "page").toBe(true);
  });

  it("focuses and highlights a requested setting target", async () => {
    await act(async () => {
      root.render(
        createElement(SettingsPage, {
          initialSectionId: "appearance",
          initialTargetId: "appearance.theme",
          onClose: vi.fn(),
          onSearch: vi.fn(),
        }),
      );
    });

    const target = container.querySelector<HTMLElement>(
      '[data-setting-id="setting-appearance.theme"]',
    );

    expect(target).not.toBeNull();
    expect(target?.dataset.settingFocused).toBe("true");
    expect(document.activeElement).toBe(target);
    expect(scrollToMock).toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1_800);
    });

    expect(target?.dataset.settingFocused).toBeUndefined();
  });

  it("keeps app settings sections active when smooth scrolling lands fractionally above them", async () => {
    await act(async () => {
      root.render(createElement(SettingsPage, {
        onClose: vi.fn(),
        onSearch: vi.fn(),
      }));
    });

    const appSettingsButton = getSidebarButton("App Settings");
    expect(appSettingsButton).not.toBeNull();

    await act(async () => {
      appSettingsButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    const voiceButton = getSidebarButton("Voice & Video");
    const notificationsButton = getSidebarButton("Notifications");
    const scroller = container.querySelector<HTMLElement>("[data-scroll-container]");

    expect(voiceButton).not.toBeNull();
    expect(notificationsButton).not.toBeNull();
    expect(scroller).not.toBeNull();

    setSectionOffset("appearance", 145);
    setSectionOffset("general", 1_080);
    setSectionOffset("notifications", 2_587);
    setSectionOffset("voice", 3_855);
    setSectionOffset("shortcuts", 5_659);
    setSectionOffset("developer", 6_800);
    Object.defineProperties(scroller, {
      scrollHeight: { configurable: true, value: 8_000 },
      clientHeight: { configurable: true, value: 1_000 },
    });

    scrollToMock.mockImplementation(function (
      this: HTMLElement,
      options?: ScrollToOptions,
    ) {
      if (typeof options?.top === "number") {
        this.scrollTop = options.top - 0.25;
      }
    });

    await act(async () => {
      voiceButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });

    expect(voiceButton?.getAttribute("aria-current") === "page").toBe(true);

    await act(async () => {
      scroller?.dispatchEvent(new Event("scroll", { bubbles: true }));
      vi.advanceTimersByTime(150);
    });

    expect(voiceButton?.getAttribute("aria-current") === "page").toBe(true);
    expect(notificationsButton?.getAttribute("aria-current") === "page").toBe(false);
  });

  function getSidebarButton(label: string): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        (button) => button.textContent?.trim() === label,
      ) ?? null
    );
  }

  function hasClass(element: Element | null, className: string): boolean {
    return element?.className.split(/\s+/).includes(className) ?? false;
  }

  function setSectionOffset(sectionId: string, offsetTop: number): void {
    const section = container.querySelector<HTMLElement>(
      `[data-settings-section-id="${sectionId}"]`,
    );
    expect(section).not.toBeNull();
    const scroller = container.querySelector<HTMLElement>("[data-scroll-container]");
    if (section) section.getBoundingClientRect = () => (
      new DOMRect(0, offsetTop - (scroller?.scrollTop ?? 0), 800, 600)
    );
  }
});
