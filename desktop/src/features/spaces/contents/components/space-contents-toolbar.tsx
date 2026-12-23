import { Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export type SpaceContentsFilter = "all" | "rooms" | "spaces";

export function SpaceContentsToolbar({
  filter,
  onFilterChange,
  onQueryChange,
  query,
}: {
  filter: SpaceContentsFilter;
  onFilterChange: (filter: SpaceContentsFilter) => void;
  onQueryChange: (query: string) => void;
  query: string;
}) {
  const { t } = useTranslation();
  const filters: Array<{
    id: SpaceContentsFilter;
    label: string;
  }> = [
    {
      id: "all",
      label: t("spaces.contents.filters.all", { defaultValue: "All" }),
    },
    {
      id: "rooms",
      label: t("spaces.contents.filters.rooms", { defaultValue: "Rooms" }),
    },
    {
      id: "spaces",
      label: t("spaces.contents.filters.spaces", { defaultValue: "Spaces" }),
    },
  ];

  return (
    <div className="flex flex-col gap-3 border-b border-border/70 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
      <div
        className="inline-flex w-fit items-center rounded-xl bg-muted/60 p-1"
        role="group"
        aria-label={t("spaces.contents.filters.label", {
          defaultValue: "Filter contents",
        })}
      >
        {filters.map((item) => (
          <Button
            key={item.id}
            type="button"
            size="sm"
            variant={filter === item.id ? "secondary" : "ghost"}
            aria-pressed={filter === item.id}
            className={cn(
              "h-8 rounded-lg px-3 text-xs",
              filter === item.id
                && "ring-1 ring-border",
            )}
            onClick={() => onFilterChange(item.id)}
          >
            {item.label}
          </Button>
        ))}
      </div>

      <label className="relative block w-full sm:max-w-72">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <span className="sr-only">
          {t("spaces.contents.search.label", {
            defaultValue: "Search loaded contents",
          })}
        </span>
        <Input
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder={t("spaces.contents.search.placeholder", {
            defaultValue: "Search loaded rooms and spaces",
          })}
          className="h-9 rounded-xl pl-9"
        />
      </label>
    </div>
  );
}
