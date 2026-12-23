import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

interface SettingsSectionProps {
  children: ReactNode;
  className?: string;
}

export function SettingsSection({ children, className }: SettingsSectionProps) {
  return (
    <section className={cn("rounded-xl border border-border bg-card p-6", className)}>
      {children}
    </section>
  );
}

