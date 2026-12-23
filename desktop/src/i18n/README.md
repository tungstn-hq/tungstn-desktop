# Localization

Tungstn uses i18next resource files so Weblate can translate strings directly from
Git.

Weblate component settings:

- File format: `i18next JSON file v4`
- File mask: `desktop/src/i18n/locales/*/translation.json`
- Monolingual base language file: `desktop/src/i18n/locales/en/translation.json`
- Base language: `en`

Initial translation files:

- `de`
- `nl`
- `fr`
- `es`
- `pt-BR`
- `zh-Hans`
- `ja`

Local workflow:

- `pnpm i18n:extract` updates the English catalog from `t()` defaults.
- `pnpm i18n:check` verifies the catalog is already up to date.
- `pnpm i18n:types` regenerates TypeScript localization types (`src/generated/i18next.d.ts`, `src/generated/resources.d.ts`).
- `pnpm i18n:types:check` verifies generated localization types match the catalogs.
- `pnpm i18n:status` reports translation coverage.
- `pnpm i18n:lint` audits remaining hardcoded user-facing strings.
