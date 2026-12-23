import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { SearchField } from "@/components/search-field";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export type SpaceContentsFilter = "all" | "rooms" | "spaces";

export interface SpaceContentsToolbarProps {
  as?: "div" | "header";
  className?: string;
  filter: SpaceContentsFilter;
  leading?: ReactNode;
  onFilterChange: (filter: SpaceContentsFilter) => void;
  onQueryChange: (query: string) => void;
  query: string;
  searchLabel?: string;
  searchPlaceholder?: string;
  showFilters?: boolean;
}

export function SpaceContentsToolbar({
  as = "div",
  className,
  filter,
  leading,
  onFilterChange,
  onQueryChange,
  query,
  searchLabel,
  searchPlaceholder,
  showFilters = true,
}: SpaceContentsToolbarProps) {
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
  const resolvedSearchLabel =
    searchLabel
    ?? t("spaces.contents.search.label", {
      defaultValue: "Search rooms and spaces",
    });
  const resolvedSearchPlaceholder =
    searchPlaceholder
    ?? t("spaces.contents.search.placeholder", {
      defaultValue: "Search rooms and spaces",
    });
  const clearLabel = t("spaces.contents.search.clear", {
    defaultValue: "Clear search",
  });
  const Container = as;

  return (
    <Container
      className={cn(
        "flex flex-col gap-2.5 border-b border-border/70 px-5 py-2.5 sm:flex-row sm:items-center sm:justify-between",
        className,
      )}
    >
      {(leading || showFilters) && (
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          {leading}
          {showFilters && (
            <div
              className="inline-flex w-fit items-center rounded-lg bg-muted/60 p-0.5"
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
                    "h-7 rounded-md px-2.5 text-xs",
                    filter === item.id && "ring-1 ring-border",
                  )}
                  onClick={() => onFilterChange(item.id)}
                >
                  {item.label}
                </Button>
              ))}
            </div>
          )}
        </div>
      )}

      <SearchField
        value={query}
        onValueChange={onQueryChange}
        label={resolvedSearchLabel}
        placeholder={resolvedSearchPlaceholder}
        clearLabel={clearLabel}
        isActive={query.trim().length > 0}
        containerClassName="w-full shrink-0 sm:w-64"
        className="h-8 rounded-lg text-xs"
      />
    </Container>
  );
}
