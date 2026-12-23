import i18n from "i18next";
import { initReactI18next } from "react-i18next";

type TranslationResource = Record<string, unknown>;
type LocaleModule = { default: TranslationResource };

const fallbackLanguage = "en";
const namespace = "translation";
const languageStorageKey = "tungstn.i18n.language";
const localeModules = import.meta.glob<LocaleModule>("./locales/*/translation.json");

const languageNames: Record<string, string> = {
  de: "Deutsch",
  en: "English",
  es: "Español",
  fr: "Français",
  ja: "日本語",
  nl: "Nederlands",
  "pt-BR": "Português (Brasil)",
  "zh-Hans": "简体中文",
};

export interface SupportedLanguage {
  code: string;
  name: string;
}

export const supportedLanguages: SupportedLanguage[] = getLocaleCodes().map((code) => ({
  code,
  name: languageNames[code] ?? code,
}));

export function isSupportedLanguage(language: string): boolean {
  return Boolean(findSupportedLanguage(language));
}

export function getSupportedLanguage(language: string | null | undefined): string {
  if (!language) return fallbackLanguage;

  const exactLanguage = findSupportedLanguage(language);
  if (exactLanguage) return exactLanguage;

  const baseLanguage = normalizeLanguage(language).split("-")[0];
  const baseMatch = supportedLanguages.find(
    (supportedLanguage) => normalizeLanguage(supportedLanguage.code).split("-")[0] === baseLanguage,
  );
  if (baseMatch) return baseMatch.code;

  return fallbackLanguage;
}

export function getCurrentLanguage(): string {
  return getSupportedLanguage(i18n.resolvedLanguage ?? i18n.language);
}

export async function initializeI18n() {
  if (i18n.isInitialized) return i18n;

  const initialLanguage = getInitialLanguage();
  const resources: Record<string, { translation: TranslationResource }> = {
    en: { translation: await loadTranslationResource(fallbackLanguage) },
  };

  if (initialLanguage !== fallbackLanguage) {
    resources[initialLanguage] = { translation: await loadTranslationResource(initialLanguage) };
  }

  await i18n
    .use(initReactI18next)
    .init({
      defaultNS: namespace,
      fallbackLng: fallbackLanguage,
      interpolation: {
        escapeValue: false,
      },
      lng: initialLanguage,
      ns: [namespace],
      react: {
        useSuspense: false,
      },
      resources,
      returnEmptyString: false,
      returnNull: false,
      supportedLngs: supportedLanguages.map((language) => language.code),
    });

  return i18n;
}

export async function setAppLanguage(language: string): Promise<void> {
  const supportedLanguage = getSupportedLanguage(language);
  await ensureLanguageLoaded(supportedLanguage);
  await i18n.changeLanguage(supportedLanguage);
  persistLanguage(supportedLanguage);
}

function getLocaleCodes(): string[] {
  const codes = Object.keys(localeModules)
    .map((path) => path.match(/\/locales\/([^/]+)\/translation\.json$/)?.[1])
    .filter((code): code is string => Boolean(code));

  return Array.from(new Set([fallbackLanguage, ...codes])).sort((left, right) => {
    if (left === fallbackLanguage) return -1;
    if (right === fallbackLanguage) return 1;
    return left.localeCompare(right);
  });
}

function findSupportedLanguage(language: string): string | undefined {
  const normalizedLanguage = normalizeLanguage(language);
  return supportedLanguages.find(
    (supportedLanguage) => normalizeLanguage(supportedLanguage.code) === normalizedLanguage,
  )?.code;
}

function normalizeLanguage(language: string): string {
  return language.toLowerCase().replace("_", "-");
}

function getInitialLanguage(): string {
  const storedLanguage = getStoredLanguage();
  if (storedLanguage) return storedLanguage;

  const navigatorLanguages = globalThis.navigator?.languages ?? [];
  for (const language of navigatorLanguages) {
    const supportedLanguage = getSupportedLanguage(language);
    if (supportedLanguage !== fallbackLanguage || language.toLowerCase().startsWith(fallbackLanguage)) {
      return supportedLanguage;
    }
  }

  return fallbackLanguage;
}

function getStoredLanguage(): string | null {
  try {
    const storedLanguage = globalThis.localStorage?.getItem(languageStorageKey);
    return storedLanguage ? getSupportedLanguage(storedLanguage) : null;
  } catch {
    return null;
  }
}

function persistLanguage(language: string): void {
  try {
    globalThis.localStorage?.setItem(languageStorageKey, language);
  } catch {
    // Language persistence should never block changing the active runtime locale.
  }
}

async function ensureLanguageLoaded(language: string): Promise<void> {
  if (i18n.hasResourceBundle(language, namespace)) return;
  i18n.addResourceBundle(language, namespace, await loadTranslationResource(language), true, true);
}

async function loadTranslationResource(language: string): Promise<TranslationResource> {
  const modulePath = Object.keys(localeModules).find((path) =>
    path.endsWith(`/locales/${language}/translation.json`),
  );
  if (!modulePath) return {};

  const loadLocaleModule = localeModules[modulePath];
  if (!loadLocaleModule) return {};

  const localeModule = await loadLocaleModule();
  return localeModule.default;
}
