import { defineConfig } from "i18next-cli";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const localeDirectory = "src/i18n/locales";
const primaryLanguage = "en";
const locales = getLocales();

export default defineConfig({
  locales,
  extract: {
    defaultNS: "translation",
    input: ["src/**/*.{ts,tsx}", "electron/**/*.ts"],
    ignore: ["src/**/*.test.{ts,tsx}", "electron/**/*.test.ts", "src/test/**", "src/i18n/**", "src/generated/**"],
    output: "src/i18n/locales/{{language}}/{{namespace}}.json",
    preservePatterns: [
      "settings.*.title",
      "ignoredUsers.settings.title",
      "roomSettings.cards.*",
      "roomSettings.tabs.*",
      "spaceSettings.cards.*",
      "spaceSettings.tabs.*",
    ],
    primaryLanguage,
    sort: true,
  },
  types: {
    input: "src/i18n/locales/en/*.json",
    output: "src/generated/i18next.d.ts",
  },
});

function getLocales(): string[] {
  try {
    const discoveredLocales = readdirSync(localeDirectory, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((locale) => existsSync(join(localeDirectory, locale, "translation.json")));

    return Array.from(new Set([primaryLanguage, ...discoveredLocales])).sort((left, right) => {
      if (left === primaryLanguage) return -1;
      if (right === primaryLanguage) return 1;
      return left.localeCompare(right);
    });
  } catch {
    return [primaryLanguage];
  }
}
