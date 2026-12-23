// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { settings, settingTargetId } from "@/features/settings/model/settings-registry";
import { AboutSettingsSection } from "./about-settings";

interface LocaleTranslationFile {
  settings?: {
    about?: Record<string, unknown>;
  };
}

interface LocaleModule {
  default: LocaleTranslationFile;
}

const localeModules = import.meta.glob<LocaleModule>(
  "../../../i18n/locales/*/translation.json",
  { eager: true },
);

const expectedLocales = ["de", "en", "es", "fr", "ja", "nl", "pt-BR", "zh-Hans"];

describe("AboutSettingsSection mission pillar removal", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders the hero card directly followed by Release Information and Project Links without mission pillars", async () => {
    await act(async () => {
      root.render(<AboutSettingsSection />);
    });

    const outerWrapper = container.firstElementChild;
    expect(outerWrapper?.tagName).toBe("DIV");
    expect(outerWrapper?.classList.contains("space-y-10")).toBe(true);

    const topLevelChildren = Array.from(outerWrapper?.children ?? []);
    expect(topLevelChildren).toHaveLength(2);
    expect(topLevelChildren.map((child) => child.tagName)).toEqual(["SECTION", "SECTION"]);

    const [heroSection, detailsSection] = topLevelChildren;
    expect(heroSection?.textContent).toContain("Tungstn Desktop");
    expect(heroSection?.querySelector('img[alt="Tungstn mascot"]')).not.toBeNull();
    expect(
      detailsSection?.querySelector(`[data-setting-id="${settingTargetId(settings.about.release)}"]`),
    ).not.toBeNull();
    expect(
      detailsSection?.querySelector(`[data-setting-id="${settingTargetId(settings.about.projectLinks)}"]`),
    ).not.toBeNull();

    expect(container.querySelector("hr")).toBeNull();
    expect(container.querySelector(".border-y")).toBeNull();

    expect(container.textContent).not.toContain("Private Means Private");
    expect(container.textContent).not.toContain("No Platform Cage");
    expect(container.textContent).not.toContain("Own Your Space");
  });

  it("removes mission pillar keys from every locale translation catalog", () => {
    const entries = Object.entries(localeModules)
      .map(([path, module]) => {
        const locale = path.match(/\/locales\/([^/]+)\/translation\.json$/)?.[1] ?? "";
        return [locale, module.default] as const;
      })
      .sort(([left], [right]) => left.localeCompare(right));

    expect(entries.map(([locale]) => locale)).toEqual(expectedLocales);

    for (const [locale, catalog] of entries) {
      const about = catalog.settings?.about;
      expect(about, `${locale}: settings.about should exist`).toBeDefined();
      expect(
        about ? Object.hasOwn(about, "mission") : false,
        `${locale}: settings.about should not contain a mission entry`,
      ).toBe(false);
    }
  });
});
