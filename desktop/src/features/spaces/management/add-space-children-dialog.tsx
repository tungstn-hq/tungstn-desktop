import {
  Loader2,
  Plus,
  X,
} from "lucide-react";
import {
  useDeferredValue,
  useEffect,
  useMemo,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import * as spaceBridge from "@/core/bridge/spaces";
import { RoomType, type SpaceSummary } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { SpaceContentsRow } from "../contents/components/space-contents-row";
import {
  SpaceContentsToolbar,
  type SpaceContentsFilter,
} from "../contents/components/space-contents-toolbar";
import {
  spaceContentsCandidateId,
  spaceContentsCandidateMatches,
  type SpaceContentsCandidate,
} from "../contents/model/space-contents-candidate";
import { addSpaceChildrenBatch } from "./add-space-children-batch";

function candidateMatchesFilter(
  candidate: SpaceContentsCandidate,
  filter: SpaceContentsFilter,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "rooms":
      return candidate.kind === "room";
    case "spaces":
      return candidate.kind === "space";
  }
}

export function AddSpaceChildrenDialog({
  directChildIds,
  onChildrenChanged,
  onCreateOrJoin,
  onOpenChange,
  open,
  parentSpace,
}: {
  directChildIds: string[];
  onChildrenChanged: () => Promise<void>;
  onCreateOrJoin?: () => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  parentSpace: SpaceSummary;
}) {
  const { t } = useTranslation();
  const rooms = useRoomStore((state) => state.rooms);
  const spaces = useSpaceStore((state) => state.spaces);
  const [filter, setFilter] = useState<SpaceContentsFilter>("all");
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query.trim().toLocaleLowerCase());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [failures, setFailures] = useState<Map<string, string>>(new Map());
  const [submitting, setSubmitting] = useState(false);
  const directChildren = useMemo(
    () => new Set(directChildIds),
    [directChildIds],
  );
  const candidates = useMemo<SpaceContentsCandidate[]>(() => {
    const roomCandidates: SpaceContentsCandidate[] = rooms
      .filter(
        (room) =>
          room.client_id === parentSpace.client_id
          && room.membership === "Joined"
          && room.room_type !== RoomType.Space
          && room.room_id !== parentSpace.space_id
          && !room.upgrade.successor_room_id
          && !directChildren.has(room.room_id),
      )
      .map((room) => ({ kind: "room", value: room }));
    const spaceCandidates: SpaceContentsCandidate[] = spaces
      .filter(
        (space) =>
          space.client_id === parentSpace.client_id
          && space.membership === "Joined"
          && space.space_id !== parentSpace.space_id
          && !space.upgrade.successor_room_id
          && !directChildren.has(space.space_id),
      )
      .map((space) => ({ kind: "space", value: space }));
    return [...roomCandidates, ...spaceCandidates];
  }, [directChildren, parentSpace.client_id, parentSpace.space_id, rooms, spaces]);
  const filteredCandidates = useMemo(
    () =>
      candidates.filter((candidate) => {
        return (
          candidateMatchesFilter(candidate, filter)
          && spaceContentsCandidateMatches(candidate, deferredQuery)
        );
      }),
    [candidates, deferredQuery, filter],
  );
  const candidateById = useMemo(
    () =>
      new Map(
        candidates.map((candidate) => [
          spaceContentsCandidateId(candidate),
          candidate,
        ]),
      ),
    [candidates],
  );

  useEffect(() => {
    if (!open) {
      setFilter("all");
      setQuery("");
      setSelectedIds(new Set());
      setFailures(new Map());
      setSubmitting(false);
    }
  }, [open, parentSpace.space_id]);

  const toggleCandidate = (candidate: SpaceContentsCandidate) => {
    const childId = spaceContentsCandidateId(candidate);
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(childId)) next.delete(childId);
      else next.add(childId);
      return next;
    });
    setFailures((current) => {
      if (!current.has(childId)) return current;
      const next = new Map(current);
      next.delete(childId);
      return next;
    });
  };

  const submit = async () => {
    if (selectedIds.size === 0 || submitting) return;
    setSubmitting(true);
    const result = await addSpaceChildrenBatch(
      [...selectedIds],
      (childId) =>
        spaceBridge.addSpaceChild(
          parentSpace.client_id,
          parentSpace.space_id,
          childId,
        ),
    );
    if (result.successfulIds.length > 0) {
      await onChildrenChanged();
    }
    setFailures(result.failures);
    setSelectedIds(new Set(result.failures.keys()));
    setSubmitting(false);
    if (result.failures.size === 0) {
      onOpenChange(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onEscapeKeyDown={(event) => {
          const targetRole = event.target instanceof HTMLElement
            ? event.target.getAttribute("role")
            : null;
          const activeRole = document.activeElement?.getAttribute("role") ?? null;
          if (
            query.length > 0
            && (targetRole === "searchbox" || activeRole === "searchbox")
          ) {
            event.preventDefault();
            setQuery("");
          }
        }}
        className="flex max-h-[min(46rem,calc(100dvh-2rem))] w-[calc(100vw-2rem)] max-w-2xl flex-col overflow-hidden p-0"
      >
        <DialogHeader className="shrink-0 pl-6 pr-12 pt-6">
          <DialogTitle>
            {t("spaces.management.add.title", {
              defaultValue: "Add to {{name}}",
              name: parentSpace.display_name,
            })}
          </DialogTitle>
          <DialogDescription>
            {t("spaces.management.add.description", {
              defaultValue:
                "Select joined rooms and spaces. Each relationship is saved independently.",
            })}
          </DialogDescription>
        </DialogHeader>

        <div className="flex min-h-0 flex-1 flex-col px-6">
          <div className="shrink-0">
            <SpaceContentsToolbar
              className="px-0 py-3"
              filter={filter}
              onFilterChange={setFilter}
              onQueryChange={setQuery}
              query={query}
            />
          </div>
          {selectedIds.size > 0 && (
            <div
              className="flex max-h-24 shrink-0 flex-wrap gap-1.5 overflow-y-auto border-b border-border/70 px-1 py-3"
              aria-label={t("spaces.management.add.selected", {
                defaultValue: "Selected rooms and spaces",
              })}
            >
              {[...selectedIds].map((childId) => {
                const candidate = candidateById.get(childId);
                if (!candidate) return null;
                return (
                  <Badge
                    key={childId}
                    variant="secondary"
                    className="gap-1 py-1 pl-2 pr-1"
                  >
                    <span className="max-w-40 truncate">
                      {candidate.value.display_name}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="-my-0.5"
                      onClick={() => toggleCandidate(candidate)}
                      aria-label={t("spaces.management.add.deselect", {
                        defaultValue: "Deselect {{name}}",
                        name: candidate.value.display_name,
                      })}
                    >
                      <X className="h-3 w-3" />
                    </Button>
                  </Badge>
                );
              })}
            </div>
          )}
          <ScrollArea className="min-h-0 max-h-[24rem] flex-1">
            <div className="my-3 overflow-hidden rounded-xl border border-border/70">
              {filteredCandidates.length > 0 ? (
                filteredCandidates.map((candidate) => {
                  const childId = spaceContentsCandidateId(candidate);
                  return (
                    <SpaceContentsRow
                      key={childId}
                      variant="candidate"
                      candidate={candidate}
                      clientId={parentSpace.client_id}
                      disabled={submitting}
                      error={failures.get(childId)}
                      selected={selectedIds.has(childId)}
                      onToggle={toggleCandidate}
                    />
                  );
                })
              ) : (
                <p className="px-5 py-10 text-center text-sm text-muted-foreground">
                  {t("spaces.management.add.empty", {
                    defaultValue:
                      "No joined rooms or spaces match this filter.",
                  })}
                </p>
              )}
            </div>
          </ScrollArea>
        </div>

        <DialogFooter variant="separated" className="shrink-0">
          {onCreateOrJoin && (
            <Button
              type="button"
              variant="ghost"
              className="h-auto min-h-9 whitespace-normal sm:mr-auto"
              disabled={submitting}
              onClick={() => {
                onOpenChange(false);
                onCreateOrJoin();
              }}
            >
              <Plus className="mr-1.5 h-4 w-4" />
              {t("spaces.management.add.createOrJoin", {
                defaultValue: "Create or join by address",
              })}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            className="h-auto min-h-9 whitespace-normal"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </Button>
          <Button
            type="button"
            className="h-auto min-h-9 whitespace-normal"
            disabled={selectedIds.size === 0 || submitting}
            onClick={() => void submit()}
          >
            {submitting && <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />}
            {t("spaces.management.add.submit", {
              count: selectedIds.size,
              defaultValue: "Add {{count}}",
            })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
