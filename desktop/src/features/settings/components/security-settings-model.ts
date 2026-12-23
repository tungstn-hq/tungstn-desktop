import type { PasswordStrengthLabel } from "@/lib/password-strength";

export const PASSWORD_STRENGTH_SEGMENTS = [0, 1, 2, 3, 4] as const;

type Translate = (key: string, options: { defaultValue: string }) => string;

export function formatPasswordStrengthLabel(
  t: Translate,
  label: PasswordStrengthLabel,
): string {
  return {
    empty: t("settings.security.password.strength.empty", { defaultValue: "No password" }),
    weak: t("settings.security.password.strength.weak", { defaultValue: "Weak" }),
    fair: t("settings.security.password.strength.fair", { defaultValue: "Fair" }),
    strong: t("settings.security.password.strength.strong", { defaultValue: "Strong" }),
    excellent: t("settings.security.password.strength.excellent", { defaultValue: "Excellent" }),
  }[label];
}

export function getPasswordChangeValidationError(
  t: Translate,
  {
    activeClientId,
    currentPassword,
    newPassword,
    newPasswordConfirm,
    passwordIsStrong,
  }: {
    activeClientId: string | null;
    currentPassword: string;
    newPassword: string;
    newPasswordConfirm: string;
    passwordIsStrong: boolean;
  },
): string | null {
  if (!activeClientId) return "";
  if (!currentPassword) {
    return t("settings.security.password.errors.currentRequired", {
      defaultValue: "Enter your current password.",
    });
  }
  if (!newPassword) {
    return t("settings.security.password.errors.newRequired", {
      defaultValue: "Enter a new password.",
    });
  }
  if (!passwordIsStrong) {
    return t("settings.security.password.errors.weak", {
      defaultValue: "Choose a stronger password.",
    });
  }
  if (newPassword !== newPasswordConfirm) {
    return t("settings.security.password.errors.mismatch", {
      defaultValue: "The new passwords do not match.",
    });
  }
  return null;
}

export function passwordStrengthColorClass(score: number): string {
  if (score >= 4) return "bg-primary";
  if (score >= 3) return "bg-success";
  if (score >= 2) return "bg-warning";
  return "bg-destructive";
}
