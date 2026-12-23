import type { LucideIcon } from "lucide-react";
import { SettingsContentContainer } from "./settings-content-container";

interface SettingsStickyHeaderProps {
  icon: LucideIcon;
  sectionId: string;
  title: string;
}

export function SettingsStickyHeader({
  icon: Icon,
  sectionId,
  title,
}: SettingsStickyHeaderProps) {
  return (
    <div
      className="sticky top-0 z-20 flex h-14 min-w-0 items-center border-b border-border/60 bg-background/90 backdrop-blur-xl"
      data-settings-section-header={sectionId}
    >
      <SettingsContentContainer className="flex h-full items-center gap-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground @[73.5rem]/settings-main:-ml-11">
          <Icon className="h-4 w-4" />
        </div>
        <h3 className="truncate text-base font-semibold text-foreground">{title}</h3>
      </SettingsContentContainer>
    </div>
  );
}
