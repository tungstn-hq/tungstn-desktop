import { Button } from "@/components/ui/button";
import { sidebarItemStackClassName } from "@/components/ui/sidebar-item-styles";
import type { SettingsSubheadingDefinition } from "@/features/settings/model/settings-navigation";
import { cn } from "@/lib/utils";

interface SettingsSubheadingNavProps {
  sectionId: string;
  subheadings: SettingsSubheadingDefinition[];
  activeSubheadingId: string | null;
  onSelect: (id: string) => void;
}

export function SettingsSubheadingNav({
  sectionId,
  subheadings,
  activeSubheadingId,
  onSelect,
}: SettingsSubheadingNavProps) {
  const activeIndex = subheadings.findIndex(({ id }) => id === activeSubheadingId);
  if (subheadings.length === 0) return null;

  return (
    <div
      className="relative my-2 ml-5 border-l border-border/60"
      data-settings-subheadings={sectionId}
    >
      {activeIndex >= 0 && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -left-px top-0 h-5 w-0.5 rounded-full bg-foreground motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out"
          style={{ transform: `translateY(calc(${activeIndex} * 2.25rem + 0.375rem))` }}
          data-settings-subheading-indicator
        />
      )}
      <ul className={sidebarItemStackClassName}>
        {subheadings.map(({ id, label }) => (
          <li key={id}>
            <Button
              type="button"
              variant="ghost"
              size="inline"
              className={cn(
                "h-8 w-full justify-start rounded-md pl-5 pr-2 text-left text-sm font-normal",
                id === activeSubheadingId ? "text-foreground" : "text-muted-foreground",
              )}
              aria-current={id === activeSubheadingId ? "location" : undefined}
              title={label}
              onClick={() => onSelect(id)}
            >
              <span className="truncate">{label}</span>
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
