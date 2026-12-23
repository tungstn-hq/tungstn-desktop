import type { ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

interface SettingsSidebarHeaderProps {
  action?: ReactNode;
  onBack: () => void;
  title: string;
}

export function SettingsSidebarHeader({
  action,
  onBack,
  title,
}: SettingsSidebarHeaderProps) {
  const { t } = useTranslation();

  return (
    <div
      className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-4"
      data-settings-sidebar-header
    >
      <Button
        type="button"
        variant="ghost"
        size="icon"
        onClick={onBack}
        aria-label={t("common.actions.back", { defaultValue: "Back" })}
      >
        <ArrowLeft className="h-5 w-5" />
      </Button>
      <h2 className="min-w-0 flex-1 truncate text-lg font-semibold text-foreground">
        {title}
      </h2>
      {action}
    </div>
  );
}
