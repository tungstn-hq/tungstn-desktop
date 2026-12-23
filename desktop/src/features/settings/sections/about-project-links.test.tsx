// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Scale } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settingTargetId, settings } from "@/features/settings/model/settings-registry";
import { AboutLinkButton, AboutSettingsSection } from "./about-settings";

function hasClass(element: Element | null | undefined, className: string): boolean {
  return element?.classList.contains(className) ?? false;
}

describe("About Project Links layout and buttons", () => {
  let container: HTMLDivElement;
  let root: Root;
  let electronApiDescriptor: PropertyDescriptor | undefined;
  let openExternal: ReturnType<typeof vi.fn>;
  let windowOpenSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    openExternal = vi.fn();
    electronApiDescriptor = Object.getOwnPropertyDescriptor(window, "electronAPI");
    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: { openExternal },
    });
    windowOpenSpy = vi.spyOn(window, "open").mockImplementation(() => null);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    windowOpenSpy.mockRestore();
    if (electronApiDescriptor) {
      Object.defineProperty(window, "electronAPI", electronApiDescriptor);
    } else {
      Reflect.deleteProperty(window, "electronAPI");
    }
  });

  it("uses settings-main and project-links container queries with min-w-0 wrappers", async () => {
    await act(async () => {
      root.render(<AboutSettingsSection />);
    });

    const releaseTarget = container.querySelector<HTMLElement>(
      `[data-setting-id="${settingTargetId(settings.about.release)}"]`,
    );
    const projectLinksTarget = container.querySelector<HTMLElement>(
      `[data-setting-id="${settingTargetId(settings.about.projectLinks)}"]`,
    );
    const releasePanel = releaseTarget?.closest("section") ?? null;
    const projectLinksPanel = projectLinksTarget?.closest("section") ?? null;
    const splitSection = projectLinksPanel?.parentElement ?? null;

    expect(releasePanel).not.toBeNull();
    expect(projectLinksPanel).not.toBeNull();
    expect(splitSection?.tagName).toBe("SECTION");
    expect(splitSection).toBe(releasePanel?.parentElement);

    expect(hasClass(splitSection, "grid")).toBe(true);
    expect(hasClass(splitSection, "gap-10")).toBe(true);
    expect(
      hasClass(splitSection, "@[56rem]/settings-main:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]"),
    ).toBe(true);
    expect(
      hasClass(splitSection, "@[56rem]/settings-main:grid-rows-[auto_auto_auto]"),
    ).toBe(true);
    expect(hasClass(splitSection, "@[56rem]/settings-main:gap-y-0")).toBe(true);
    expect(
      hasClass(splitSection, "lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]"),
    ).toBe(false);

    expect(hasClass(releasePanel, "min-w-0")).toBe(true);
    expect(hasClass(releasePanel, "@[56rem]/settings-main:row-span-3")).toBe(true);
    expect(hasClass(releasePanel, "@[56rem]/settings-main:grid")).toBe(true);
    expect(hasClass(releasePanel, "@[56rem]/settings-main:grid-rows-subgrid")).toBe(true);
    expect(hasClass(projectLinksPanel, "min-w-0")).toBe(true);
    expect(hasClass(projectLinksPanel, "@[56rem]/settings-main:row-span-2")).toBe(true);
    expect(hasClass(projectLinksPanel, "@[56rem]/settings-main:grid")).toBe(true);
    expect(hasClass(projectLinksPanel, "@[56rem]/settings-main:grid-rows-subgrid")).toBe(true);

    const releaseBody = releasePanel?.children[1] ?? null;
    expect(hasClass(releaseBody, "@[56rem]/settings-main:row-span-2")).toBe(true);
    expect(hasClass(releaseBody, "@[56rem]/settings-main:grid-rows-subgrid")).toBe(true);
    const releaseCard = releaseBody?.firstElementChild ?? null;
    expect(hasClass(releaseCard, "flex")).toBe(true);
    expect(hasClass(releaseCard, "flex-col")).toBe(true);
    const updateDetailsWrapper = releaseBody?.children[1] ?? null;
    expect(hasClass(updateDetailsWrapper, "empty:hidden")).toBe(true);

    const projectLinksBody = projectLinksPanel?.children[1] ?? null;
    expect(hasClass(projectLinksBody, "min-w-0")).toBe(true);
    expect(hasClass(projectLinksBody, "@container/project-links")).toBe(true);
    expect(hasClass(projectLinksBody, "flex")).toBe(true);
    expect(hasClass(projectLinksBody, "flex-col")).toBe(true);

    const linksGrid = projectLinksBody?.firstElementChild ?? null;
    expect(linksGrid?.tagName).toBe("DIV");
    expect(hasClass(linksGrid, "grid")).toBe(true);
    expect(hasClass(linksGrid, "flex-1")).toBe(true);
    expect(hasClass(linksGrid, "grid-cols-1")).toBe(true);
    expect(hasClass(linksGrid, "gap-3")).toBe(true);
    expect(hasClass(linksGrid, "@[30rem]/project-links:grid-cols-2")).toBe(true);
    expect(hasClass(linksGrid, "@[30rem]/project-links:auto-rows-fr")).toBe(true);
    expect(hasClass(linksGrid, "sm:grid-cols-2")).toBe(false);
  });

  it("renders external Project Links with inline ExternalLink and License & Notices as an in-app action", async () => {
    await act(async () => {
      root.render(<AboutSettingsSection />);
    });

    const projectLinksTarget = container.querySelector<HTMLElement>(
      `[data-setting-id="${settingTargetId(settings.about.projectLinks)}"]`,
    );
    const projectLinksPanel = projectLinksTarget?.closest("section") ?? null;
    const buttons = Array.from(projectLinksPanel?.querySelectorAll("button") ?? []);

    expect(buttons).toHaveLength(4);

    buttons.forEach((button, index) => {
      expect(hasClass(button, "h-full")).toBe(true);
      expect(hasClass(button, "min-h-24")).toBe(true);
      expect(hasClass(button, "w-full")).toBe(true);
      expect(hasClass(button, "min-w-0")).toBe(true);
      expect(hasClass(button, "overflow-hidden")).toBe(true);
      expect(hasClass(button, "whitespace-normal")).toBe(true);
      expect(hasClass(button, "whitespace-nowrap")).toBe(false);
      expect(hasClass(button, "break-words")).toBe(true);
      expect(hasClass(button, "px-4")).toBe(true);
      expect(hasClass(button, "py-4")).toBe(true);

      const leadingIconWrapper = button.children[0] ?? null;
      expect(leadingIconWrapper?.tagName).toBe("SPAN");
      expect(leadingIconWrapper?.getAttribute("aria-hidden")).toBe("true");

      const contentWrapper = button.children[1] ?? null;
      expect(hasClass(contentWrapper, "min-w-0")).toBe(true);

      const titleSpan = contentWrapper?.children[0] ?? null;
      expect(titleSpan?.tagName).toBe("SPAN");
      expect(hasClass(titleSpan, "block")).toBe(true);
      expect(hasClass(titleSpan, "break-words")).toBe(true);
      expect(hasClass(titleSpan, "flex")).toBe(false);

      const externalIcon = titleSpan?.querySelector("svg") ?? null;
      if (index === 2) {
        expect(titleSpan?.textContent).toBe("License & Notices");
        expect(externalIcon).toBeNull();
      } else {
        expect(externalIcon).not.toBeNull();
        expect(externalIcon?.getAttribute("aria-hidden")).toBe("true");
        expect(hasClass(externalIcon, "inline")).toBe(true);
        expect(hasClass(externalIcon, "ml-1.5")).toBe(true);
        expect(hasClass(externalIcon, "align-[-0.125em]")).toBe(true);
      }

      const descriptionSpan = contentWrapper?.children[1] ?? null;
      expect(descriptionSpan?.tagName).toBe("SPAN");
      expect(hasClass(descriptionSpan, "block")).toBe(true);
      expect(hasClass(descriptionSpan, "break-words")).toBe(true);
      if (index === 2) {
        expect(descriptionSpan?.textContent).toBe(
          "View Tungstn’s GPLv3 license and open-source acknowledgements.",
        );
      }
    });
  });

  it("renders the inline ExternalLink icon by default on AboutLinkButton and opens external URLs", async () => {
    await act(async () => {
      root.render(
        <AboutLinkButton
          url="https://github.com/tungstn-hq/tungstn-desktop"
          icon={<Scale className="h-4 w-4" />}
          label="Source Code"
          description="View the desktop client repository."
        />,
      );
    });

    const button = container.querySelector("button");
    expect(button).not.toBeNull();

    const titleSpan = button?.children[1]?.children[0] ?? null;
    const externalIcon = titleSpan?.querySelector("svg") ?? null;
    expect(externalIcon).not.toBeNull();
    expect(externalIcon?.getAttribute("aria-hidden")).toBe("true");
    expect(hasClass(externalIcon, "inline")).toBe(true);
    expect(hasClass(externalIcon, "ml-1.5")).toBe(true);
    expect(hasClass(externalIcon, "align-[-0.125em]")).toBe(true);

    await act(async () => {
      button?.click();
    });

    expect(openExternal).toHaveBeenCalledWith("https://github.com/tungstn-hq/tungstn-desktop");
  });

  it("omits the ExternalLink icon when external is false and invokes onOpen without calling openExternalUrl", async () => {
    const onOpen = vi.fn();

    await act(async () => {
      root.render(
        <AboutLinkButton
          external={false}
          url="https://github.com/tungstn-hq/tungstn-desktop/blob/main/LICENSING.md"
          onOpen={onOpen}
          icon={<Scale className="h-4 w-4" />}
          label="License & Notices"
          description="View GPLv3 license and open-source acknowledgements."
        />,
      );
    });

    const button = container.querySelector("button");
    expect(button).not.toBeNull();

    const leadingIconWrapper = button?.children[0] ?? null;
    expect(leadingIconWrapper?.getAttribute("aria-hidden")).toBe("true");

    const titleSpan = button?.children[1]?.children[0] ?? null;
    expect(titleSpan?.textContent).toBe("License & Notices");
    expect(titleSpan?.querySelector("svg")).toBeNull();

    await act(async () => {
      button?.click();
    });

    expect(onOpen).toHaveBeenCalledOnce();
    expect(openExternal).not.toHaveBeenCalled();
    expect(windowOpenSpy).not.toHaveBeenCalled();
  });
});
