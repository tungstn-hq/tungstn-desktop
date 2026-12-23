import { treeKeys } from "./space-tree-shortcuts";
import {
  ListTree,
  Network,
  Plus,
} from "lucide-react";
import {
  useDeferredValue,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { SpaceNavigationItem } from "@/stores/space-store";
import { RoomType } from "@/core/types";
import type {
  SpaceContentsController,
  SpaceContentsControllerSnapshot,
} from "../controller/space-contents-controller";
import { spaceContentsAction } from "../model/space-contents-action";
import type {
  VisibleSpaceItem,
  VisibleSpaceRoomRow,
} from "../model/visible-space-rows";
import { SpaceBranchStatus } from "./space-branch-status";
import { SpaceContentsRow } from "./space-contents-row";
import {
  SpaceContentsToolbar,
  type SpaceContentsFilter,
} from "./space-contents-toolbar";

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

export function SpaceContentsSurface({
  clientId,
  controller,
  navigationPath,
  onAdd,
  onNavigateBreadcrumb,
  onOpenPreview,
  onOpenRoom,
  onOpenSpace,
  snapshot,
}: {
  clientId: string;
  controller: SpaceContentsController;
  navigationPath: SpaceNavigationItem[];
  onAdd: (() => void) | null;
  onNavigateBreadcrumb: (index: number) => void;
  onOpenPreview: (
    row: VisibleSpaceRoomRow,
    returnFocusElement: HTMLDivElement | null,
  ) => void;
  onOpenRoom: (roomId: string) => void;
  onOpenSpace: (row: VisibleSpaceRoomRow) => void;
  snapshot: SpaceContentsControllerSnapshot;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query.trim().toLocaleLowerCase());
  const [filter, setFilter] = useState<SpaceContentsFilter>("all");
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const roomRows = useMemo(
    () =>
      snapshot.items.filter(
        (item): item is VisibleSpaceRoomRow => item.kind === "room",
      ),
    [snapshot.items],
  );
  const filteredItems = useMemo<VisibleSpaceItem[]>(() => {
    if (!deferredQuery && filter === "all") return snapshot.items;
    return roomRows.filter(
      (row) =>
        rowMatchesFilter(row, filter)
        && rowMatchesQuery(row, deferredQuery),
    );
  }, [deferredQuery, filter, roomRows, snapshot.items]);
  const filteredRows = useMemo(
    () =>
      filteredItems.filter(
        (item): item is VisibleSpaceRoomRow => item.kind === "room",
      ),
    [filteredItems],
  );
  const hasUnloadedResults = snapshot.items.some(
    (item) => item.kind === "branchStatus" && item.status === "loadMore",
  );

  const focusRow = (row: VisibleSpaceRoomRow | undefined) => {
    if (!row) return;
    controller.setFocusedRow(row.key);
    requestAnimationFrame(() => rowRefs.current.get(row.key)?.focus());
  };

  const activateRow = (row: VisibleSpaceRoomRow) => {
    const action = spaceContentsAction(row.room);
    if (action === "openRoom") {
      onOpenRoom(row.room.room_id);
    } else if (action === "openSpace") {
      onOpenSpace(row);
    } else if (
      action === "join"
      || action === "knock"
      || action === "invite"
    ) {
      onOpenPreview(row, rowRefs.current.get(row.key) ?? null);
    }
  };

  const handleTreeKeyDown = (
    event: KeyboardEvent<HTMLDivElement>,
    row: VisibleSpaceRoomRow,
  ) => {
    const index = filteredRows.findIndex((candidate) => candidate.key === row.key);
    if (event.key === treeKeys.previous) {
      event.preventDefault();
      focusRow(filteredRows[index - 1]);
    } else if (event.key === treeKeys.next) {
      event.preventDefault();
      focusRow(filteredRows[index + 1]);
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
    } else if (event.key === treeKeys.open) {
      event.preventDefault();
      activateRow(row);
    }
  };

  let headingContext: ReactNode = (
    <p className="mt-1 text-sm text-muted-foreground">
      {t("spaces.contents.description", {
        defaultValue:
          "Browse rooms and expand joined subspaces without leaving this page.",
      })}
    </p>
  );
  if (navigationPath.length > 1) {
    headingContext = (
      <nav
        className="mt-1 flex min-w-0 flex-wrap items-center gap-1 text-xs text-muted-foreground"
        aria-label={t("spaces.contents.breadcrumbs", {
          defaultValue: "Space navigation path",
        })}
      >
        {navigationPath.map((entry, index) => {
          const isCurrent = index === navigationPath.length - 1;
          return (
            <span
              key={`${entry.clientId}:${entry.spaceId}:${index}`}
              className="inline-flex items-center gap-1"
            >
              {index > 0 && <span aria-hidden>/</span>}
              <Button
                type="button"
                variant="ghost"
                size="inline"
                className="max-w-48 truncate px-1 py-0.5"
                aria-current={isCurrent ? "page" : undefined}
                onClick={() => onNavigateBreadcrumb(index)}
              >
                {entry.displayName}
              </Button>
            </span>
          );
        })}
      </nav>
    );
  }

  const renderItem = (item: VisibleSpaceItem) => {
    if (item.kind === "branchStatus") {
      return (
        <SpaceBranchStatus
          key={item.key}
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

    let focused = filteredRows[0]?.key === item.key;
    if (snapshot.focusedRowKey) {
      focused = snapshot.focusedRowKey === item.key;
    }
    return (
      <SpaceContentsRow
        key={item.key}
        variant="home"
        ref={(node) => {
          if (node) rowRefs.current.set(item.key, node);
          else rowRefs.current.delete(item.key);
        }}
        clientId={clientId}
        focused={focused}
        row={item}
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
  if (snapshot.rootLoading && roomRows.length === 0) {
    contents = (
      <div className="space-y-3 p-5" aria-label="Loading contents">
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
        defaultValue: "No loaded contents match this filter.",
      });
    }
    contents = (
      <div className="flex min-h-44 flex-col items-center justify-center px-6 py-8 text-center">
        <div className="grid h-11 w-11 place-items-center rounded-xl bg-muted text-muted-foreground">
          <Network className="h-5 w-5" />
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
            <Plus className="mr-1.5 h-4 w-4" />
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
      <header className="flex flex-col gap-4 px-5 py-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary">
            <ListTree className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <h2 className="text-base font-semibold text-foreground">
              {t("spaces.contents.title", { defaultValue: "Contents" })}
            </h2>
            {headingContext}
          </div>
        </div>
        {onAdd && (
          <Button type="button" size="sm" onClick={onAdd}>
            <Plus className="mr-1.5 h-4 w-4" />
            {t("spaces.contents.add", {
              defaultValue: "Add room or space",
            })}
          </Button>
        )}
      </header>

      <SpaceContentsToolbar
        filter={filter}
        onFilterChange={setFilter}
        onQueryChange={setQuery}
        query={query}
      />

      {contents}
    </section>
  );
}
