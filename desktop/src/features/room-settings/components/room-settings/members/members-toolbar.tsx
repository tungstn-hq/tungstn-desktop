import type { RefObject } from "react";
import { CheckSquare, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { SearchField } from "@/components/search-field";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { MemberSortKey, PeopleSegment, RoleFilterKey } from "./types";

export interface RoleFilterOption {
  key: string;
  label: string;
  count: number;
}

export interface MembersToolbarProps {
  kind: "room" | "space";
  segment: PeopleSegment;
  onSegmentChange: (segment: PeopleSegment) => void;
  counts: {
    members: number;
    invited: number;
    muted: number;
    banned: number;
  };
  query: string;
  onQueryChange: (value: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
  showSearch: boolean;
  showRoleAndSort: boolean;
  roleFilter: RoleFilterKey;
  onRoleFilterChange: (value: RoleFilterKey) => void;
  roleFilterOptions: readonly RoleFilterOption[];
  showMutedRoleFilter: boolean;
  joinedMutedCount: number;
  sortBy: MemberSortKey;
  onSortByChange: (value: MemberSortKey) => void;
  showSelectToggle: boolean;
  selectMode: boolean;
  onToggleSelectMode: () => void;
  refreshing: boolean;
  loading: boolean;
  onRefresh: () => void;
}

export function MembersToolbar({
  kind,
  segment,
  onSegmentChange,
  counts,
  query,
  onQueryChange,
  searchRef,
  showSearch,
  showRoleAndSort,
  roleFilter,
  onRoleFilterChange,
  roleFilterOptions,
  showMutedRoleFilter,
  joinedMutedCount,
  sortBy,
  onSortByChange,
  showSelectToggle,
  selectMode,
  onToggleSelectMode,
  refreshing,
  loading,
  onRefresh,
}: MembersToolbarProps) {
  const { t } = useTranslation();

  const segments: Array<{ id: PeopleSegment; label: string; count: number }> = [
    {
      id: "members",
      label: t("roomPeople.segments.members", { defaultValue: "Members" }),
      count: counts.members,
    },
  ];
  if (counts.invited > 0) {
    segments.push({
      id: "invited",
      label: t("roomPeople.segments.invited", { defaultValue: "Invited" }),
      count: counts.invited,
    });
  }
  if (counts.muted > 0) {
    segments.push({
      id: "muted",
      label: kind === "space"
        ? t("roomPeople.segments.restricted", { defaultValue: "Restricted" })
        : t("roomPeople.segments.muted", { defaultValue: "Muted" }),
      count: counts.muted,
    });
  }
  if (counts.banned > 0) {
    segments.push({
      id: "banned",
      label: t("roomPeople.segments.banned", { defaultValue: "Banned" }),
      count: counts.banned,
    });
  }

  const showSegmentBar = segments.length > 1;
  const showControlsRow = showSearch || showRoleAndSort || showSelectToggle;

  return (
    <div className="space-y-3">
      {showSegmentBar && (
        <div
          role="tablist"
          aria-label={t("roomPeople.segments.ariaLabel", { defaultValue: "Member categories" })}
          className="inline-flex flex-wrap items-center gap-1 rounded-lg bg-muted/60 p-1"
        >
          {segments.map((item) => {
            const active = segment === item.id;
            return (
              <Button
                key={item.id}
                type="button"
                role="tab"
                size="sm"
                variant={active ? "secondary" : "ghost"}
                aria-selected={active}
                data-segment={item.id}
                className={cn(
                  "h-7 gap-1.5 rounded-md px-2.5 text-xs font-medium",
                  active
                    ? "bg-background text-foreground shadow-xs hover:bg-background"
                    : "text-muted-foreground hover:text-foreground",
                )}
                onClick={() => onSegmentChange(item.id)}
              >
                <span>{item.label}</span>
                <span className="text-[11px] opacity-75 tabular-nums">{item.count}</span>
              </Button>
            );
          })}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {showSearch && (
          <SearchField
            ref={searchRef}
            value={query}
            onValueChange={onQueryChange}
            label={t("roomPeople.find", { defaultValue: "Find a member" })}
            placeholder={t("roomPeople.search", {
              defaultValue: "Search by name, Matrix ID, or :homeserver",
            })}
            clearLabel={t("roomPeople.clearSearch", { defaultValue: "Clear search" })}
            isActive={query.trim().length > 0}
            containerClassName="min-w-0 flex-1 basis-52"
          />
        )}

        {showRoleAndSort && segment === "members" && (
          <>
            <Select
              value={roleFilter}
              onValueChange={(value) => onRoleFilterChange(value)}
            >
              <SelectTrigger
                size="sm"
                aria-label={t("roomPeople.filters.roleLabel", { defaultValue: "Filter by role" })}
                className="w-auto min-w-32 text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">
                  {t("roomPeople.filters.allRoles", { defaultValue: "All roles" })}
                </SelectItem>
                {roleFilterOptions.map((option) => (
                  <SelectItem key={option.key} value={option.key}>
                    {option.label} ({option.count})
                  </SelectItem>
                ))}
                {showMutedRoleFilter && (
                  <SelectItem value="muted">
                    {t("roomPeople.filters.mutedOnly", { defaultValue: "Muted" })} ({joinedMutedCount})
                  </SelectItem>
                )}
              </SelectContent>
            </Select>

            <Select
              value={sortBy}
              onValueChange={(value) => onSortByChange(value as MemberSortKey)}
            >
              <SelectTrigger
                size="sm"
                aria-label={t("roomPeople.sort.label", { defaultValue: "Sort members" })}
                className="w-auto min-w-28 text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="role">
                  {t("roomPeople.sort.role", { defaultValue: "Role" })}
                </SelectItem>
                <SelectItem value="name">
                  {t("roomPeople.sort.name", { defaultValue: "Name (A–Z)" })}
                </SelectItem>
                <SelectItem value="homeserver">
                  {t("roomPeople.sort.homeserver", { defaultValue: "Homeserver" })}
                </SelectItem>
              </SelectContent>
            </Select>
          </>
        )}

        <div className={cn("flex shrink-0 items-center gap-1", !showControlsRow && "ml-auto")}>
          {showSelectToggle && (
            <Button
              type="button"
              size="sm"
              variant={selectMode ? "secondary" : "ghost"}
              aria-pressed={selectMode}
              onClick={onToggleSelectMode}
            >
              <CheckSquare aria-hidden="true" className="size-3.5" />
              {selectMode
                ? t("roomPeople.select.done", { defaultValue: "Done" })
                : t("roomPeople.select.enter", { defaultValue: "Select" })}
            </Button>
          )}
          <SimpleTooltip
            content={t("roomPeople.refresh", { defaultValue: "Refresh members and permissions" })}
          >
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={loading}
              aria-label={t("roomPeople.refresh", { defaultValue: "Refresh members and permissions" })}
              className="text-muted-foreground"
              onClick={onRefresh}
            >
              <RefreshCw
                aria-hidden="true"
                className={cn("size-3.5", refreshing && "animate-spin")}
              />
            </Button>
          </SimpleTooltip>
        </div>
      </div>
    </div>
  );
}
