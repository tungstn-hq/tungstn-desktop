import { describe, expect, it } from "vitest";
import {
  PASSWORD_STRENGTH_SEGMENTS,
  getPasswordChangeValidationError,
  passwordStrengthColorClass,
} from "./security-settings-model";

const translate = (_key: string, options: { defaultValue: string }) => options.defaultValue;

describe("security-settings-model", () => {
  it("exposes stable password-strength segment ids", () => {
    expect(PASSWORD_STRENGTH_SEGMENTS).toEqual([0, 1, 2, 3, 4]);
  });

  it("maps password scores to status colors", () => {
    expect(passwordStrengthColorClass(1)).toBe("bg-destructive");
    expect(passwordStrengthColorClass(2)).toBe("bg-warning");
    expect(passwordStrengthColorClass(3)).toBe("bg-success");
    expect(passwordStrengthColorClass(4)).toBe("bg-primary");
  });

  it("validates password-change fields", () => {
    expect(getPasswordChangeValidationError(translate, {
      activeClientId: "client",
      currentPassword: "",
      newPassword: "new-password",
      newPasswordConfirm: "new-password",
      passwordIsStrong: true,
    })).toBe("Enter your current password.");
    expect(getPasswordChangeValidationError(translate, {
      activeClientId: "client",
      currentPassword: "current",
      newPassword: "new-password",
      newPasswordConfirm: "different",
      passwordIsStrong: true,
    })).toBe("The new passwords do not match.");
  });
});
