import fs from "node:fs";
import path from "node:path";
import { createInstance } from "i18next";

// Reuse the app catalogs without importing the renderer's Vite/React bootstrap.
export const nativeI18n = createInstance();

export async function initializeNativeI18n(locale: string): Promise<void> {
  const directory = path.join(__dirname, "../src/i18n/locales");
  const locales = fs.readdirSync(directory).filter((name) => fs.existsSync(path.join(directory, name, "translation.json")));
  const normalized = locale.replaceAll("_", "-").toLowerCase();
  const language = locales.find((name) => name.toLowerCase() === normalized)
    ?? locales.find((name) => name.toLowerCase().split("-")[0] === normalized.split("-")[0]) ?? "en";
  const resources = Object.fromEntries([...new Set(["en", language])].map((name) => [name, {
    translation: JSON.parse(fs.readFileSync(path.join(directory, name, "translation.json"), "utf8")) as Record<string, unknown>,
  }]));
  await nativeI18n.init({ lng: language, fallbackLng: "en", resources, returnEmptyString: false, interpolation: { escapeValue: false } });
}
