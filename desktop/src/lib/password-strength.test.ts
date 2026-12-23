import { describe, expect, it } from "vitest";
import { evaluatePasswordStrength } from "./password-strength";

describe("evaluatePasswordStrength", () => {
  it("rejects short and common passwords", () => {
    expect(evaluatePasswordStrength("P@ssword1").isStrong).toBe(false);
    expect(evaluatePasswordStrength("short").isStrong).toBe(false);
  });

  it("accepts strong passphrases without composition-only rules", () => {
    const result = evaluatePasswordStrength("correct horse battery staple 1949");

    expect(result.isStrong).toBe(true);
    expect(result.score).toBeGreaterThanOrEqual(3);
  });

  it("uses account-specific inputs when scoring", () => {
    const password = "tungstn-desktop-client";
    const withoutInputs = evaluatePasswordStrength(password);
    const withInputs = evaluatePasswordStrength(password, [password]);

    expect(withInputs.score).toBeLessThan(withoutInputs.score);
  });
});
