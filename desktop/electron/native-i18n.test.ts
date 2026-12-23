import { describe, expect, it } from "vitest";
import { initializeNativeI18n, nativeI18n } from "./native-i18n";

describe("native catalog loading", () => {
  it("loads the app catalog, normalizes locales, and falls back for untranslated strings", async () => {
    await initializeNativeI18n("pt_BR");
    expect(nativeI18n.language).toBe("pt-BR");
    expect(nativeI18n.t("nativeShutdown.keepWaiting")).toBe("Keep waiting");
    await initializeNativeI18n("unavailable/../../locale");
    expect(nativeI18n.language).toBe("en");
    expect(nativeI18n.t("nativeShutdown.reviewTitle")).toBe("Sign-in cleanup needs attention");
  });
});
