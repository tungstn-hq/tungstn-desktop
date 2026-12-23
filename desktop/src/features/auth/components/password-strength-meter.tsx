import { useTranslation } from "react-i18next";
import type { PasswordStrengthResult } from "@/lib/password-strength";
import { cn } from "@/lib/utils";
import { passwordStrengthColorClass } from "../model/login";

const segments = ["one", "two", "three", "four", "five"] as const;

export function PasswordStrengthMeter({ id, strength }: { id: string; strength: PasswordStrengthResult }) {
  const { t } = useTranslation();
  const label = {
    empty: t("settings.security.password.strength.empty", { defaultValue: "No password" }),
    weak: t("settings.security.password.strength.weak", { defaultValue: "Weak" }),
    fair: t("settings.security.password.strength.fair", { defaultValue: "Fair" }),
    strong: t("settings.security.password.strength.strong", { defaultValue: "Strong" }),
    excellent: t("settings.security.password.strength.excellent", { defaultValue: "Excellent" }),
  }[strength.label];

  return (
    <div id={id} className="space-y-1.5">
      <div className="grid grid-cols-5 gap-1" aria-hidden="true">
        {segments.map((key, index) => (
          <div key={key} className={cn("h-1 rounded-full bg-muted", index <= strength.score && passwordStrengthColorClass(strength.score))} />
        ))}
      </div>
      <div className="flex min-w-0 items-center justify-between gap-3 text-xs" aria-live="polite">
        <span className={cn("font-medium", strength.isStrong ? "text-success" : "text-muted-foreground")}>{label}</span>
        {!strength.isStrong && (
          <span className="text-muted-foreground">
            {t("settings.security.password.strength.required", { defaultValue: "Strong required" })}
          </span>
        )}
      </div>
      {strength.feedback[0] && <p className="break-words text-xs text-muted-foreground">{strength.feedback[0]}</p>}
    </div>
  );
}
