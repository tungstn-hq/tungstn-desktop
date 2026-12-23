// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setAppLanguage } from "@/i18n";
import { AboutSettingsSection } from "./about-settings";

interface AboutTranslationSection {
  productName?: string;
  tagline?: string;
  stats?: Record<string, string>;
  hero?: {
    title?: string;
    description?: string;
    mascotAlt?: string;
  };
}

interface TranslationCatalog {
  settings?: {
    about?: AboutTranslationSection;
  };
}

const EXPECTED_HERO_COPY = {
  productName: "Tungstn Desktop",
  tagline: "Open community chat, built on Matrix.",
  title: "Community chat, built to stay yours.",
  description:
    "Private rooms, shared spaces, media, and voice in a native desktop client. Built on Matrix and free software, with no paywalls, no tracking, and no platform lock-in.",
  mascotAlt: "Tungstn mascot",
} as const;

const EXPECTED_NON_ENGLISH_LOCALES = [
  "de",
  "es",
  "fr",
  "ja",
  "nl",
  "pt-BR",
  "zh-Hans",
] as const;

const localeModules = import.meta.glob<{ default: TranslationCatalog }>(
  "../../../i18n/locales/*/translation.json",
  { eager: true },
);

function getLocaleCatalogs(): Map<string, TranslationCatalog> {
  const catalogs = new Map<string, TranslationCatalog>();
  for (const [modulePath, moduleValue] of Object.entries(localeModules)) {
    const locale = modulePath.match(/\/locales\/([^/]+)\/translation\.json$/)?.[1];
    if (locale) {
      catalogs.set(locale, moduleValue.default);
    }
  }
  return catalogs;
}

describe("AboutSettingsSection hero copy", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    await setAppLanguage("en");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    await setAppLanguage("en");
  });

  it("renders the approved hero copy, stats row, and mascot art", async () => {
    await act(async () => {
      root.render(createElement(AboutSettingsSection));
    });

    const heroSection = container.querySelector("section");
    expect(heroSection).not.toBeNull();

    const heroText = heroSection?.textContent ?? "";
    expect(heroText).toContain(EXPECTED_HERO_COPY.productName);
    expect(heroText).toContain(EXPECTED_HERO_COPY.tagline);

    const headline = heroSection?.querySelector("h4");
    expect(headline?.textContent).toBe(EXPECTED_HERO_COPY.title);

    const description = heroSection?.querySelector("p");
    expect(description?.textContent).toBe(EXPECTED_HERO_COPY.description);

    expect(heroText).toContain("Version");
    expect(heroText).toContain(__TUNGSTN_APP_VERSION__);
    expect(heroText).not.toContain("License");
    expect(heroText).not.toContain(__TUNGSTN_APP_LICENSE__);
    expect(heroText).not.toContain("Runtime");
    expect(heroText).not.toContain("Electron");
    expect(heroText).not.toContain("—");

    expect(heroSection?.querySelector(`img[alt="${EXPECTED_HERO_COPY.mascotAlt}"]`)).not.toBeNull();

    expect(heroText).not.toContain("doesn’t mine your life");
    expect(heroText).not.toContain("Turns out community chat");
    expect(heroText).not.toContain("ad-driven platforms");
  });

  it("renders localized hero copy and mascot art for non-English locales", async () => {
    const nlAbout = getLocaleCatalogs().get("nl")?.settings?.about;
    expect(nlAbout?.tagline).toBeTruthy();
    expect(nlAbout?.hero?.title).toBeTruthy();
    expect(nlAbout?.hero?.description).toBeTruthy();

    await setAppLanguage("nl");

    await act(async () => {
      root.render(createElement(AboutSettingsSection));
    });

    const heroSection = container.querySelector("section");
    expect(heroSection).not.toBeNull();
    expect(heroSection?.textContent).toContain(nlAbout!.tagline!);
    expect(heroSection?.querySelector("h4")?.textContent).toBe(nlAbout!.hero!.title!);
    expect(heroSection?.querySelector("p")?.textContent).toBe(nlAbout!.hero!.description!);
    expect(heroSection?.querySelector('img[alt="Tungstn mascotte"]')).not.toBeNull();
  });

  it("matches the approved hero copy in en/translation.json", () => {
    const catalogs = getLocaleCatalogs();
    const enAbout = catalogs.get("en")?.settings?.about;

    expect(enAbout).toBeDefined();
    expect(enAbout?.productName).toBe(EXPECTED_HERO_COPY.productName);
    expect(enAbout?.tagline).toBe(EXPECTED_HERO_COPY.tagline);
    expect(enAbout?.hero?.title).toBe(EXPECTED_HERO_COPY.title);
    expect(enAbout?.hero?.description).toBe(EXPECTED_HERO_COPY.description);
    expect(enAbout?.hero?.mascotAlt).toBe(EXPECTED_HERO_COPY.mascotAlt);
    expect(enAbout?.stats?.runtime).toBeUndefined();
  });

  it("provides localized hero copy and omits unused runtime stat across all non-English locale files", () => {
    const catalogs = getLocaleCatalogs();
    const nonEnglishLocales = Array.from(catalogs.keys())
      .filter((locale) => locale !== "en")
      .sort((left, right) => left.localeCompare(right));

    expect(nonEnglishLocales).toEqual([...EXPECTED_NON_ENGLISH_LOCALES]);

    for (const locale of nonEnglishLocales) {
      const about = catalogs.get(locale)?.settings?.about;
      expect(about, `${locale} should define settings.about`).toBeDefined();
      expect(about?.tagline?.trim(), `${locale} settings.about.tagline should be translated`).not.toBe("");
      expect(about?.tagline, `${locale} settings.about.tagline should differ from English`).not.toBe(
        EXPECTED_HERO_COPY.tagline,
      );
      expect(about?.hero?.title?.trim(), `${locale} settings.about.hero.title should be translated`).not.toBe("");
      expect(about?.hero?.title, `${locale} settings.about.hero.title should differ from English`).not.toBe(
        EXPECTED_HERO_COPY.title,
      );
      expect(
        about?.hero?.description?.trim(),
        `${locale} settings.about.hero.description should be translated`,
      ).not.toBe("");
      expect(
        about?.hero?.description,
        `${locale} settings.about.hero.description should differ from English`,
      ).not.toBe(EXPECTED_HERO_COPY.description);
      expect(about?.stats?.runtime, `${locale} settings.about.stats.runtime should be removed`).toBeUndefined();
    }

    expect(catalogs.get("nl")?.settings?.about?.hero?.mascotAlt).toBe("Tungstn mascotte");
  });
});
