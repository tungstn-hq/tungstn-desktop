import {
  AppWindow,
  LayoutGrid,
  Loader2,
  Monitor,
  RefreshCw,
  Search,
  X,
  type LucideIcon,
} from "lucide-react";
import { useRef, type KeyboardEvent, type RefObject } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { PickerFilter, PickerStrings } from "./picker-api";

interface PickerToolbarTab {
  id: PickerFilter;
  label: string;
  icon: LucideIcon;
}

export interface PickerModalHeaderProps {
  titleText: string;
  activeFilter: PickerFilter;
  screenCount: number;
  windowCount: number;
  searchQuery: string;
  isStarting: boolean;
  manualRefreshInFlight: boolean;
  strings: PickerStrings;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onSelectFilter: (filter: PickerFilter) => void;
  onSearchChange: (value: string) => void;
  onManualRefresh: () => void;
  onCancel: () => void;
}

export function PickerModalHeader({
  titleText,
  activeFilter,
  screenCount,
  windowCount,
  searchQuery,
  isStarting,
  manualRefreshInFlight,
  strings,
  searchInputRef,
  onSelectFilter,
  onSearchChange,
  onManualRefresh,
  onCancel,
}: PickerModalHeaderProps) {
  const tabRefs = useRef<Partial<Record<PickerFilter, HTMLButtonElement | null>>>({});

  const tabs: PickerToolbarTab[] = [
    { id: "all", label: strings.tabAll, icon: LayoutGrid },
    { id: "screens", label: `${strings.tabScreens} (${screenCount})`, icon: Monitor },
    { id: "windows", label: `${strings.tabWindows} (${windowCount})`, icon: AppWindow },
  ];

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % tabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = tabs.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    event.stopPropagation();
    const nextTab = tabs[nextIndex];
    if (!nextTab) return;
    onSelectFilter(nextTab.id);
    tabRefs.current[nextTab.id]?.focus();
  };

  return (
    <div className="border-b border-border/70 px-6 pb-4 pt-5">
      <div className="flex items-center justify-between gap-3">
        <h1 id="picker-title" className="truncate text-xl font-semibold text-foreground">
          {titleText}
        </h1>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-slot="refresh-btn"
            aria-label={strings.refreshTooltip}
            title={`${strings.refreshTooltip} (F5)`}
            disabled={isStarting}
            onClick={onManualRefresh}
          >
            <RefreshCw
              aria-hidden="true"
              className={cn("h-4 w-4", manualRefreshInFlight && "animate-spin")}
            />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-slot="close-btn"
            aria-label={strings.closeTooltip}
            title={`${strings.closeTooltip} (Esc)`}
            onClick={onCancel}
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label={titleText}
          className="inline-flex items-center gap-1 rounded-xl bg-muted/60 p-1"
        >
          {tabs.map((tab, index) => {
            const Icon = tab.icon;
            const isActive = activeFilter === tab.id;
            return (
              <Button
                key={tab.id}
                ref={(node) => {
                  tabRefs.current[tab.id] = node;
                }}
                type="button"
                role="tab"
                data-slot={`tab-${tab.id}`}
                aria-selected={isActive}
                tabIndex={isActive ? 0 : -1}
                size="sm"
                variant={isActive ? "secondary" : "ghost"}
                className={cn(
                  "h-8 rounded-lg px-3 text-xs",
                  isActive && "ring-1 ring-border",
                )}
                onClick={() => onSelectFilter(tab.id)}
                onKeyDown={(event) => handleTabKeyDown(event, index)}
              >
                <Icon aria-hidden="true" className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
              </Button>
            );
          })}
        </div>

        <div className="relative w-full max-w-60 sm:w-56">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            ref={searchInputRef}
            type="search"
            role="searchbox"
            data-slot="search-input"
            value={searchQuery}
            placeholder={strings.searchPlaceholder}
            aria-label={strings.searchPlaceholder}
            className="h-8 pl-8 pr-7 text-xs"
            onChange={(event) => onSearchChange(event.target.value)}
          />
          {searchQuery.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-slot="search-clear-btn"
              aria-label={strings.closeTooltip}
              className="absolute right-1 top-1/2 -translate-y-1/2"
              onClick={() => {
                onSearchChange("");
                searchInputRef.current?.focus();
              }}
            >
              <X aria-hidden="true" className="h-3 w-3" />
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

export interface PickerModalFooterProps {
  qualitySummary: string | null;
  isSwitch: boolean;
  isStarting: boolean;
  canConfirm: boolean;
  primaryActionLabel: string;
  strings: PickerStrings;
  onStopSharing: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}

export function PickerModalFooter({
  qualitySummary,
  isSwitch,
  isStarting,
  canConfirm,
  primaryActionLabel,
  strings,
  onStopSharing,
  onCancel,
  onConfirm,
}: PickerModalFooterProps) {
  return (
    <div className="flex items-center justify-between gap-3 border-t border-border/70 px-6 py-4">
      <div className="flex min-w-0 items-center gap-2">
        {qualitySummary && (
          <Badge
            variant="outline"
            data-slot="quality-chip"
            className="shrink-0 font-normal text-muted-foreground"
          >
            {qualitySummary}
          </Badge>
        )}
        {isSwitch && (
          <Button
            type="button"
            variant="destructive-ghost"
            size="sm"
            data-slot="stop-sharing-btn"
            disabled={isStarting}
            onClick={onStopSharing}
          >
            {strings.stopSharing}
          </Button>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <Button
          type="button"
          variant="ghost"
          data-slot="cancel-btn"
          onClick={onCancel}
        >
          {strings.cancel}
        </Button>
        <Button
          type="button"
          data-slot="share-btn"
          disabled={!canConfirm}
          aria-busy={isStarting}
          onClick={onConfirm}
        >
          {isStarting && (
            <Loader2
              aria-hidden="true"
              data-slot="share-spinner"
              className="h-4 w-4 animate-spin"
            />
          )}
          <span data-slot="share-btn-label">{primaryActionLabel}</span>
        </Button>
      </div>
    </div>
  );
}
