import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { LoginShaderBackground } from "@/components/ui/login-shader-background";
import { TungstnMark } from "@/components/ui/tungstn-mark";
import { TungstnWordmark } from "@/components/ui/tungstn-wordmark";

interface LoginShellProps {
  children: ReactNode;
}

export function LoginShell({ children }: LoginShellProps) {
  return (
    <div className="relative h-screen overflow-hidden bg-background">
      <LoginShaderBackground />

      <div className="relative z-10 flex h-full w-full items-center justify-center overflow-y-auto py-6">
        <div className="mx-4 my-auto min-w-0 w-full max-w-md space-y-6 rounded-2xl border border-border/80 bg-card/86 p-5 shadow-2xl shadow-black/15 backdrop-blur-xl dark:bg-card/84 dark:shadow-black/45 sm:mx-6 sm:p-8">
          {children}
        </div>
      </div>
    </div>
  );
}

export function LoginHeader({ subtitle }: { subtitle: string }) {
  const { t } = useTranslation();

  return (
    <div className="space-y-3 text-center">
      <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-foreground/10 text-foreground">
        <TungstnMark
          style={{ filter: "drop-shadow(0 2px 4px rgba(0, 0, 0, 0.2))" }}
        />
      </div>
      <h1 className="flex justify-center pt-0.5 text-foreground">
        <TungstnWordmark />
        <span className="sr-only">
          {t("app.name", { defaultValue: "Tungstn" })}
        </span>
      </h1>
      <p className="text-sm text-muted-foreground">{subtitle}</p>
    </div>
  );
}
