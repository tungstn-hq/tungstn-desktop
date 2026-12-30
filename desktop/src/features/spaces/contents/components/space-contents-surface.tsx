import { treeKeys } from "./space-tree-shortcuts";
import {
  AlertCircle,
  Loader2,
  Network,
  Plus,
  RefreshCw,
} from "lucide-react";
import {
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import type { SpaceNavigationItem } from "@/stores/space-store";
import { RoomType, type RoomSummary, type SpaceSummary } from "@/core/types";
import type {
  SpaceContentsController,
  SpaceContentsControllerSnapshot,
} from "../controller/space-contents-controller";
import { spaceContentsAction } from "../model/space-contents-action";
import {
  collectOutdatedDirectChildren,
  filterSupersededSpaceItems,
  getSpaceChildReplacement,
  groupSiblingRoomIds,
  type OutdatedSpaceChild,
  type SpaceUpgradeLookup,
} from "../model/space-room-upgrades";
import type {
  VisibleSpaceBranchStatusRow,
  VisibleSpaceItem,
  VisibleSpaceRoomRow,
} from "../model/visible-space-rows";
import { SpaceBranchStatus } from "./space-branch-status";
import { SpaceContentsRow } from "./space-contents-row";
import {
  SpaceContentsToolbar,
  type SpaceContentsFilter,
} from "./space-contents-toolbar";
import { SpaceOutdatedLinksBanner } from "./space-outdated-links-banner";

const EMPTY_FALLBACK_ROWS: VisibleSpaceRoomRow[] = [];

function rowMatchesFilter(
  row: VisibleSpaceRoomRow,
  filter: SpaceContentsFilter,
): boolean {
  if (filter === "all") return true;
  const isSpace = row.room.room_type === RoomType.Space;
  return filter === "spaces" ? isSpace : !isSpace;
}

function rowMatchesQuery(row: VisibleSpaceRoomRow, query: string): boolean {
  if (!query) return true;
  const searchable = [
    row.room.display_name,
    row.room.name,
    row.room.topic,
    row.room.canonical_alias,
    row.room.room_id,
  ]
    .filter(Boolean)
    .join("\n")
    .toLocaleLowerCase();
  return searchable.includes(query);
}

function isInteractiveChildTarget(
  event: KeyboardEvent<HTMLDivElement>,
): boolean {
  const target = event.target;
  if (!(target instanceof HTMLElement) || target === event.currentTarget) {
    return false;
  }
  return Boolean(
    target.closest(
      "button, input, textarea, select, a, [contenteditable='true']",
    ),
  );
}

export function SpaceContentsSurface({
  canEditChildren = false,
  clientId,
  controller,
  fallbackJoinedRows = EMPTY_FALLBACK_ROWS,
  joinedRoomIds,
  joinedRoomsById,
  joinedSpacesById,
  navigationPath,
  onAdd,
  onNavigateBreadcrumb,
  onOpenPreview,
  onOpenRoom,
  onOpenSpace,
  onUpdateOutdatedLinks,
  scrollContainerRef,
  snapshot,
  upgradeLookup = null,
}: {
  canEditChildren?: boolean;
  clientId: string;
  controller: SpaceContentsController;
  fallbackJoinedRows?: VisibleSpaceRoomRow[];
  joinedRoomIds?: ReadonlySet<string>;
  joinedRoomsById?: ReadonlyMap<string, RoomSummary>;
  joinedSpacesById?: ReadonlyMap<string, SpaceSummary>;
  navigationPath: SpaceNavigationItem[];
  onAdd: (() => void) | null;
  onNavigateBreadcrumb: (index: number) => void;
  onOpenPreview: (
    row: VisibleSpaceRoomRow,
    returnFocusElement: HTMLDivElement | null,
  ) => void;
  onOpenRoom: (roomId: string) => void;
  onOpenSpace: (row: VisibleSpaceRoomRow) => void;
  onUpdateOutdatedLinks?: (
    targets: readonly OutdatedSpaceChild[],
  ) => Promise<Map<string, string>>;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  snapshot: SpaceContentsControllerSnapshot;
  upgradeLookup?: SpaceUpgradeLookup | null;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query.trim().toLocaleLowerCase());
  const [filter, setFilter] = useState<SpaceContentsFilter>("all");
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const rootLoadMoreRef = useRef<HTMLDivElement | null>(null);
  const hasKnownUpgrades = Boolean(
    upgradeLookup && upgradeLookup.directSuccessorById.size > 0,
  );
  const siblingsByParent = useMemo(
    () => (hasKnownUpgrades ? groupSiblingRoomIds(snapshot.items) : null),
    [hasKnownUpgrades, snapshot.items],
  );
  const visibleSnapshotItems = useMemo(
    () =>
      hasKnownUpgrades
        ? filterSupersededSpaceItems(
            snapshot.items,
            upgradeLookup,
            siblingsByParent ?? undefined,
          )
        : snapshot.items,
    [hasKnownUpgrades, siblingsByParent, snapshot.items, upgradeLookup],
  );
  const outdatedDirectChildren = useMemo(
    () =>
      hasKnownUpgrades
        ? collectOutdatedDirectChildren(
            snapshot.items,
            snapshot.rootSpaceId,
            upgradeLookup,
            siblingsByParent ?? undefined,
          )
        : [],
    [hasKnownUpgrades, siblingsByParent, snapshot.items, snapshot.rootSpaceId, upgradeLookup],
  );
  const roomRows = useMemo(
    () =>
      visibleSnapshotItems.filter(
        (item): item is VisibleSpaceRoomRow => item.kind === "room",
      ),
    [visibleSnapshotItems],
  );
  const usingFallback =
    roomRows.length === 0
    && fallbackJoinedRows.length > 0
    && (snapshot.rootLoading || snapshot.rootError !== null || snapshot.root === null);
  const isFallbackLoading =
    usingFallback && (snapshot.rootLoading || (!snapshot.root && !snapshot.rootError));
  const isFallbackError =
    usingFallback && !snapshot.rootLoading && snapshot.rootError !== null;
  const effectiveRoomRows = usingFallback ? fallbackJoinedRows : roomRows;
  const filteredItems = useMemo<readonly VisibleSpaceItem[]>(() => {
    if (usingFallback) {
      if (!deferredQuery && filter === "all") return fallbackJoinedRows;
      return fallbackJoinedRows.filter(
        (row) =>
          rowMatchesFilter(row, filter)
          && rowMatchesQuery(row, deferredQuery),
      );
    }
    if (!deferredQuery && filter === "all") return visibleSnapshotItems;
    return roomRows.filter(
      (row) =>
        rowMatchesFilter(row, filter)
        && rowMatchesQuery(row, deferredQuery),
    );
  }, [
    deferredQuery,
    fallbackJoinedRows,
    filter,
    roomRows,
    usingFallback,
    visibleSnapshotItems,
  ]);
  const filteredRows = useMemo(
    () =>
      filteredItems.filter(
        (item): item is VisibleSpaceRoomRow => item.kind === "room",
      ),
    [filteredItems],
  );
  const hasSubspaces = useMemo(
    () => effectiveRoomRows.some((row) => row.room.room_type === RoomType.Space),
    [effectiveRoomRows],
  );
  const hasUnloadedResults = !usingFallback && snapshot.items.some(
    (item) =>
      item.kind === "branchStatus"
      && (
        item.status === "loadMore"
        || item.status === "paginating"
        || item.status === "paginationError"
      ),
  );
  const showFilterTabs =
    hasSubspaces || hasUnloadedResults || filter !== "all";
  const hasExpandableRows = useMemo(
    () => filteredRows.some((row) => row.expandable),
    [filteredRows],
  );
  const isNormalBrowsing =
    query.trim() === "" && deferredQuery === "" && filter === "all";
  const rootLoadMoreItem = useMemo(
    () =>
      !usingFallback && isNormalBrowsing
        ? filteredItems.find(
            (item): item is VisibleSpaceBranchStatusRow =>
              item.kind === "branchStatus"
              && item.status === "loadMore"
              && item.branchId === snapshot.rootSpaceId
              && item.level === 1,
          ) ?? null
        : null,
    [filteredItems, isNormalBrowsing, snapshot.rootSpaceId, usingFallback],
  );
  const rootLoadMoreKey = rootLoadMoreItem?.key ?? null;
  const rootLoadMoreBranchId = rootLoadMoreItem?.branchId ?? null;
  const loadedItemCount = snapshot.items.length;

  useEffect(() => {
    if (
      !isNormalBrowsing
      || !rootLoadMoreKey
      || !rootLoadMoreBranchId
      || typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const target = rootLoadMoreRef.current;
    if (!target) return;

    const container = scrollContainerRef?.current ?? null;
    const viewport =
      container?.querySelector<HTMLElement>("[data-radix-scroll-area-viewport]")
      ?? container;
    let triggered = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (triggered) return;
        if (entries.some((entry) => entry.isIntersecting)) {
          triggered = true;
          observer.disconnect();
          void controller.paginate(rootLoadMoreBranchId);
        }
      },
      { root: viewport, rootMargin: "240px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [
    controller,
    isNormalBrowsing,
    loadedItemCount,
    rootLoadMoreBranchId,
    rootLoadMoreKey,
    scrollContainerRef,
  ]);
  const activeFocusedRowKey = useMemo(
    () =>
      snapshot.focusedRowKey
      && filteredRows.some((row) => row.key === snapshot.focusedRowKey)
        ? snapshot.focusedRowKey
        : (filteredRows[0]?.key ?? null),
    [filteredRows, snapshot.focusedRowKey],
  );

  const focusRow = (row: VisibleSpaceRoomRow | undefined) => {
    if (!row) return;
    controller.setFocusedRow(row.key);
    requestAnimationFrame(() => rowRefs.current.get(row.key)?.focus());
  };

  const getRowReplacement = (row: VisibleSpaceRoomRow) => {
    if (usingFallback || !hasKnownUpgrades || !upgradeLookup || !siblingsByParent) {
      return null;
    }
    const siblings = siblingsByParent.get(row.parentSpaceId) ?? new Set<string>();
    return getSpaceChildReplacement(row.room.room_id, siblings, upgradeLookup);
  };

  const activateRow = (row: VisibleSpaceRoomRow) => {
    const replacement = getRowReplacement(row);
    if (replacement?.isJoinedToSuccessor) {
      if (replacement.successorSummary?.kind === "space") {
        const space = replacement.successorSummary.space;
        onOpenSpace({
          ...row,
          room: {
            ...row.room,
            room_id: space.space_id,
            display_name: space.display_name,
            room_type: RoomType.Space,
            membership: "Joined",
          },
        });
        return;
      }
      onOpenRoom(replacement.successorId);
      return;
    }

    const action = spaceContentsAction(row.room, joinedRoomIds);
    if (action === "openRoom") {
      onOpenRoom(row.room.room_id);
    } else if (action === "openSpace") {
      onOpenSpace(row);
    } else {
      onOpenPreview(row, rowRefs.current.get(row.key) ?? null);
    }
  };

  const handleTreeKeyDown = (
    event: KeyboardEvent<HTMLDivElement>,
    row: VisibleSpaceRoomRow,
  ) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const index = filteredRows.findIndex((candidate) => candidate.key === row.key);
    if (event.key === treeKeys.previous) {
      event.preventDefault();
      focusRow(filteredRows[index - 1]);
    } else if (event.key === treeKeys.next) {
      event.preventDefault();
      focusRow(filteredRows[index + 1]);
    } else if (event.key === treeKeys.first) {
      if (isInteractiveChildTarget(event)) return;
      event.preventDefault();
      focusRow(filteredRows[0]);
    } else if (event.key === treeKeys.last) {
      if (isInteractiveChildTarget(event)) return;
      event.preventDefault();
      focusRow(filteredRows.at(-1));
    } else if (event.key === treeKeys.collapse) {
      event.preventDefault();
      if (row.expanded) {
        controller.collapse(row);
        return;
      }
      const parent = [...filteredRows]
        .slice(0, index)
        .reverse()
        .find(
          (candidate) =>
            candidate.path.length === row.path.length - 1
            && row.path
              .slice(0, -1)
              .every((roomId, pathIndex) => candidate.path[pathIndex] === roomId),
        );
      focusRow(parent);
    } else if (event.key === treeKeys.expand) {
      event.preventDefault();
      if (row.expandable && !row.expanded) {
        void controller.expand(row);
        return;
      }
      if (row.expanded) {
        const child = filteredRows[index + 1];
        if (child?.level === row.level + 1) focusRow(child);
      }
    } else if (
      event.key === treeKeys.open
      || event.key === treeKeys.activate
    ) {
      if (isInteractiveChildTarget(event)) return;
      event.preventDefault();
      activateRow(row);
    }
  };

  const titleLabel =
    effectiveRoomRows.length > 0 && !hasSubspaces && !hasUnloadedResults
      ? t("spaces.contents.roomsTitle", { defaultValue: "Rooms" })
      : t("spaces.contents.title", { defaultValue: "Contents" });

  let leadingHeader: ReactNode = (
    <h2 className="shrink-0 text-sm font-semibold text-foreground">
      {titleLabel}
    </h2>
  );
  if (navigationPath.length > 1) {
    leadingHeader = (
      <div className="flex min-w-0 items-center">
        <h2 className="sr-only">{titleLabel}</h2>
        <nav
          className="flex min-w-0 flex-wrap items-center gap-1 text-sm text-muted-foreground"
          aria-label={t("spaces.contents.breadcrumbs", {
            defaultValue: "Space navigation path",
          })}
        >
          {navigationPath.map((entry, index) => {
            const isCurrent = index === navigationPath.length - 1;
            return (
              <span
                key={`${entry.clientId}:${entry.spaceId}:${index}`}
                className="inline-flex min-w-0 items-center gap-1"
              >
                {index > 0 && <span aria-hidden="true">/</span>}
                <Button
                  type="button"
                  variant="ghost"
                  size="inline"
                  className={cn(
                    "max-w-44 truncate px-1.5 py-0.5 text-sm",
                    isCurrent
                      ? "font-semibold text-foreground"
                      : "font-normal text-muted-foreground",
                  )}
                  aria-current={isCurrent ? "page" : undefined}
                  onClick={() => onNavigateBreadcrumb(index)}
                >
                  {entry.displayName}
                </Button>
              </span>
            );
          })}
        </nav>
      </div>
    );
  }

  const searchLabel = hasSubspaces || hasUnloadedResults
    ? t("spaces.contents.search.label", {
        defaultValue: "Search rooms and spaces",
      })
    : t("spaces.contents.search.labelRooms", {
        defaultValue: "Search rooms",
      });
  const searchPlaceholder = hasSubspaces || hasUnloadedResults
    ? t("spaces.contents.search.placeholder", {
        defaultValue: "Search rooms and spaces",
      })
    : t("spaces.contents.search.placeholderRooms", {
        defaultValue: "Search rooms",
      });

  const renderItem = (item: VisibleSpaceItem) => {
    if (item.kind === "branchStatus") {
      const isRootLoadMore = item.key === rootLoadMoreKey;
      return (
        <SpaceBranchStatus
          key={item.key}
          ref={isRootLoadMore ? rootLoadMoreRef : undefined}
          row={item}
          onLoadMore={(branchId) => {
            void controller.paginate(branchId);
          }}
          onRetry={(branchId) => {
            void controller.reset(branchId);
          }}
        />
      );
    }

    const focused = activeFocusedRowKey === item.key;
    const replacement = getRowReplacement(item);
    const effectiveId =
      replacement?.isJoinedToSuccessor && !canEditChildren
        ? replacement.successorId
        : item.room.room_id;
    const joinedSpace = joinedSpacesById?.get(effectiveId) ?? null;
    const joinedRoom = joinedRoomsById?.get(effectiveId) ?? null;
    return (
      <SpaceContentsRow
        key={item.key}
        variant="home"
        ref={(node) => {
          if (node) rowRefs.current.set(item.key, node);
          else rowRefs.current.delete(item.key);
        }}
        canEditChildren={canEditChildren}
        clientId={clientId}
        focused={focused}
        joinedRoom={joinedRoom}
        joinedRoomIds={joinedRoomIds}
        joinedSpace={joinedSpace}
        replacement={replacement}
        row={item}
        showExpandColumn={hasExpandableRows}
        onActivate={activateRow}
        onFocus={(row) => controller.setFocusedRow(row.key)}
        onKeyDown={handleTreeKeyDown}
        onToggle={(row) => {
          void controller.toggleExpanded(row);
        }}
      />
    );
  };

  const hasAppliedFilter = Boolean(deferredQuery || filter !== "all");
  let contents: ReactNode;
  if (usingFallback) {
    let fallbackBody: ReactNode;
    if (filteredItems.length > 0) {
      fallbackBody = (
        <div
          role="tree"
          aria-label={t("spaces.contents.treeLabel", {
            defaultValue: "Space contents",
          })}
        >
          {filteredItems.map(renderItem)}
        </div>
      );
    } else {
      fallbackBody = (
        <div className="flex min-h-44 flex-col items-center justify-center px-6 py-8 text-center">
          <div className="grid h-11 w-11 place-items-center rounded-xl bg-muted text-muted-foreground">
            <Network aria-hidden="true" className="h-5 w-5" />
          </div>
          <p className="mt-3 text-sm font-medium">
            {t("spaces.contents.noMatches", {
              defaultValue: "No matching rooms or spaces.",
            })}
          </p>
        </div>
      );
    }

    contents = (
      <>
        {isFallbackError && snapshot.rootError ? (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-3 border-b border-warning/25 bg-warning/10 px-5 py-2.5 text-xs"
          >
            <div className="flex min-w-0 items-start gap-2 text-foreground">
              <AlertCircle
                aria-hidden="true"
                className="mt-0.5 h-4 w-4 shrink-0 text-warning"
              />
              <div className="min-w-0">
                <p className="font-medium">
                  {t("spaces.contents.fallback.errorTitle", {
                    defaultValue:
                      "Couldn't load discoverable rooms from the server. Showing joined rooms.",
                  })}
                </p>
                <p className="mt-0.5 text-muted-foreground">
                  {snapshot.rootError.message}
                </p>
              </div>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="h-7 shrink-0 px-2.5 text-xs"
              onClick={() => {
                void controller.reset(snapshot.rootSpaceId);
              }}
            >
              <RefreshCw aria-hidden="true" className="mr-1.5 h-3.5 w-3.5" />
              {t("common.retry", { defaultValue: "Retry" })}
            </Button>
          </div>
        ) : null}

        {fallbackBody}

        {isFallbackLoading ? (
          <div
            role="status"
            className="flex items-center gap-2 border-t border-border/60 bg-muted/20 px-5 py-2.5 text-xs text-muted-foreground"
          >
            <Loader2
              aria-hidden="true"
              className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none"
            />
            <span>
              {t("spaces.contents.fallback.loadingMore", {
                defaultValue: "Loading more rooms from server…",
              })}
            </span>
          </div>
        ) : null}
      </>
    );
  } else if (snapshot.rootLoading && roomRows.length === 0) {
    contents = (
      <div
        className="space-y-3 p-5"
        aria-label={t("spaces.contents.loading", {
          defaultValue: "Loading contents",
        })}
      >
        {[0, 1, 2].map((index) => (
          <div key={index} className="flex items-center gap-3">
            <Skeleton className="h-9 w-9 rounded-xl" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-3.5 w-36" />
              <Skeleton className="h-3 w-56 max-w-full" />
            </div>
          </div>
        ))}
      </div>
    );
  } else if (snapshot.rootError && roomRows.length === 0) {
    contents = (
      <div className="flex min-h-40 flex-col items-center justify-center gap-3 px-6 py-8 text-center">
        <p className="max-w-md text-sm text-muted-foreground">
          {snapshot.rootError.message}
        </p>
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            void controller.reset(snapshot.rootSpaceId);
          }}
        >
          {t("common.retry", { defaultValue: "Retry" })}
        </Button>
      </div>
    );
  } else if (filteredItems.length > 0) {
    contents = (
      <>
        <div
          role="tree"
          aria-label={t("spaces.contents.treeLabel", {
            defaultValue: "Space contents",
          })}
        >
          {filteredItems.map(renderItem)}
        </div>
        {hasUnloadedResults && hasAppliedFilter && (
          <div className="border-t border-border/70 bg-muted/20 px-5 py-2 text-xs text-muted-foreground">
            {t("spaces.contents.partialResults", {
              defaultValue:
                "Results include loaded branches only. Expand or load a branch to search more.",
            })}
          </div>
        )}
      </>
    );
  } else {
    let emptyLabel: string = t("spaces.contents.empty", {
      defaultValue: "This space has no rooms or subspaces yet.",
    });
    if (hasAppliedFilter) {
      emptyLabel = t("spaces.contents.noMatches", {
        defaultValue: "No matching rooms or spaces.",
      });
    }
    contents = (
      <div className="flex min-h-44 flex-col items-center justify-center px-6 py-8 text-center">
        <div className="grid h-11 w-11 place-items-center rounded-xl bg-muted text-muted-foreground">
          <Network aria-hidden="true" className="h-5 w-5" />
        </div>
        <p className="mt-3 text-sm font-medium">{emptyLabel}</p>
        {!hasAppliedFilter && onAdd && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="mt-4"
            onClick={onAdd}
          >
            <Plus aria-hidden="true" className="mr-1.5 h-4 w-4" />
            {t("spaces.contents.addFirst", {
              defaultValue: "Add the first room or space",
            })}
          </Button>
        )}
      </div>
    );
  }

  return (
    <section className="overflow-hidden rounded-2xl border border-border/80 bg-card/85 shadow-sm backdrop-blur-sm">
      <SpaceContentsToolbar
        as="header"
        leading={leadingHeader}
        filter={filter}
        showFilters={showFilterTabs}
        onFilterChange={setFilter}
        onQueryChange={setQuery}
        query={query}
        searchLabel={searchLabel}
        searchPlaceholder={searchPlaceholder}
      />

      {!usingFallback && canEditChildren && outdatedDirectChildren.length > 0 ? (
        <SpaceOutdatedLinksBanner
          outdatedChildren={outdatedDirectChildren}
          onUpdateOutdatedLinks={onUpdateOutdatedLinks}
        />
      ) : null}

      {contents}
    </section>
  );
}
