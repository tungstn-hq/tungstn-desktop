import {
  Loader2,
  Plus,
} from "lucide-react";
import {
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import * as spaceBridge from "@/core/bridge/spaces";
import {
  RoomType,
  type SpaceSettingsState,
  type SpaceSummary,
} from "@/core/types";
import { SettingsPanel, SettingsPanelHeading } from "@/shared/settings-shell";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { SpaceContentsRow } from "../../contents/components/space-contents-row";
import { useSpaceContents } from "../../contents/controller/use-space-contents";
import {
  buildSpaceUpgradeLookup,
  getSpaceChildReplacement,
  type SpaceChildReplacementInfo,
} from "../../contents/model/space-room-upgrades";
import type { VisibleSpaceRoomRow } from "../../contents/model/visible-space-rows";
import { AddSpaceChildrenDialog } from "../../management/add-space-children-dialog";
import { updateSpaceChildLink } from "../../management/update-space-child-links";
import { ErrorNotice, LoadingNotice } from "./space-settings-shared";

export function SpaceContentsSettings({
  space,
  settings,
}: {
  space: SpaceSummary;
  settings: SpaceSettingsState | null;
}) {
  const { t } = useTranslation();
  const rooms = useRoomStore((state) => state.rooms);
  const spaces = useSpaceStore((state) => state.spaces);
  const { controller, snapshot } = useSpaceContents(
    space.client_id,
    space.space_id,
  );
  const [addOpen, setAddOpen] = useState(false);
  const [actingChildId, setActingChildId] = useState<string | null>(null);
  const [updatingChildId, setUpdatingChildId] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] =
    useState<VisibleSpaceRoomRow | null>(null);
  const [errorByChildId, setErrorByChildId] =
    useState<Map<string, string>>(new Map());
  const children = useMemo(
    () =>
      snapshot?.items.filter(
        (item): item is VisibleSpaceRoomRow =>
          item.kind === "room" && item.level === 1,
      ) ?? [],
    [snapshot?.items],
  );
  const directChildIdSet = useMemo(
    () => new Set(children.map((child) => child.room.room_id)),
    [children],
  );
  const upgradeLookup = useMemo(
    () => buildSpaceUpgradeLookup(space.client_id, rooms, spaces),
    [rooms, space.client_id, spaces],
  );
  const roomCount = children.filter(
    (child) => child.room.room_type !== RoomType.Space,
  ).length;
  const spaceCount = children.filter(
    (child) => child.room.room_type === RoomType.Space,
  ).length;
  const canEdit = settings?.permissions.can_edit_children ?? false;
  const removeBusy =
    removeTarget !== null && actingChildId === removeTarget.room.room_id;

  if (!settings || !controller || !snapshot) {
    return <LoadingNotice />;
  }

  const handleRemoveDialogOpenChange = (open: boolean) => {
    if (open || removeBusy) return;
    setRemoveTarget(null);
  };

  const handleConfirmRemove = async () => {
    if (!removeTarget || removeBusy) return;
    const childId = removeTarget.room.room_id;
    setActingChildId(childId);
    setErrorByChildId((current) => {
      const next = new Map(current);
      next.delete(childId);
      return next;
    });
    try {
      await spaceBridge.removeSpaceChild(
        space.client_id,
        space.space_id,
        childId,
      );
      await controller.reset(space.space_id);
      setRemoveTarget(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setErrorByChildId((current) => new Map(current).set(childId, message));
    } finally {
      setActingChildId(null);
    }
  };

  const handleUpdateLink = async (
    row: VisibleSpaceRoomRow,
    replacement: SpaceChildReplacementInfo,
  ) => {
    if (!canEdit || actingChildId || updatingChildId) return;
    const childId = row.room.room_id;
    setUpdatingChildId(childId);
    setErrorByChildId((current) => {
      const next = new Map(current);
      next.delete(childId);
      return next;
    });
    try {
      await updateSpaceChildLink({
        clientId: space.client_id,
        parentSpaceId: space.space_id,
        oldChildId: childId,
        successorId: replacement.successorId,
        successorAlreadyInBranch: replacement.successorAlreadyInBranch,
      });
      await controller.reset(space.space_id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setErrorByChildId((current) => new Map(current).set(childId, message));
    } finally {
      setUpdatingChildId(null);
    }
  };

  let contents: ReactNode;
  if (snapshot.rootLoading && children.length === 0) {
    contents = <LoadingNotice />;
  } else if (snapshot.rootError && children.length === 0) {
    contents = (
      <div className="space-y-3">
        <ErrorNotice message={snapshot.rootError.message} />
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void controller.reset(space.space_id)}
        >
          {t("common.retry", { defaultValue: "Retry" })}
        </Button>
      </div>
    );
  } else if (children.length === 0) {
    contents = (
      <div className="rounded-xl border border-border/70 bg-card px-5 py-4 text-sm text-muted-foreground">
        {t("spaceSettings.contents.empty", {
          defaultValue: "This space does not advertise any rooms yet.",
        })}
      </div>
    );
  } else {
    contents = (
      <div className="overflow-hidden rounded-xl border border-border/70 bg-card">
        {children.map((child) => {
          const replacement = getSpaceChildReplacement(
            child.room.room_id,
            directChildIdSet,
            upgradeLookup,
          );
          return (
            <SpaceContentsRow
              key={child.key}
              variant="manage"
              busy={actingChildId === child.room.room_id}
              canRemove={canEdit}
              canUpdateLink={canEdit}
              clientId={space.client_id}
              error={errorByChildId.get(child.room.room_id)}
              replacement={replacement}
              row={child}
              updating={updatingChildId === child.room.room_id}
              onRemove={setRemoveTarget}
              onUpdateLink={(targetRow, targetReplacement) => {
                void handleUpdateLink(targetRow, targetReplacement);
              }}
            />
          );
        })}
      </div>
    );
  }

  return (
    <div className="space-y-10">
      <SettingsPanel
        heading={(
          <SettingsPanelHeading
            title={t("spaceSettings.cards.contents.title", {
              defaultValue: "Rooms and subspaces",
            })}
          />
        )}
        action={canEdit ? (
          <Button type="button" size="sm" onClick={() => setAddOpen(true)}>
            <Plus className="h-4 w-4" />
            {t("spaces.contents.add", {
              defaultValue: "Add room or space",
            })}
          </Button>
        ) : undefined}
      >
        <dl className="grid gap-x-8 gap-y-1 sm:grid-cols-2">
          <div className="flex items-center justify-between gap-4 py-1.5">
            <dt className="text-sm font-medium text-foreground">
              {t("spaceSettings.contents.rooms", {
                defaultValue: "Rooms",
              })}
            </dt>
            <dd className="text-right text-sm tabular-nums text-muted-foreground">
              {roomCount}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-4 py-1.5">
            <dt className="text-sm font-medium text-foreground">
              {t("spaceSettings.contents.subspaces", {
                defaultValue: "Subspaces",
              })}
            </dt>
            <dd className="text-right text-sm tabular-nums text-muted-foreground">
              {spaceCount}
            </dd>
          </div>
        </dl>

        {contents}
      </SettingsPanel>

      <Dialog
        open={removeTarget !== null}
        onOpenChange={handleRemoveDialogOpenChange}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              {t("spaceSettings.contents.removeDialog.title", {
                defaultValue: "Remove from space",
              })}
            </DialogTitle>
            <DialogDescription>
              {t("spaceSettings.contents.removeDialog.description", {
                defaultValue:
                  "Remove {{child}} from {{parent}}? This only removes the relationship. The room or space itself will not be deleted.",
                child: removeTarget?.room.display_name ?? "",
                parent: space.display_name,
              })}
            </DialogDescription>
          </DialogHeader>
          {removeTarget && (
            <div className="rounded-xl border border-border/70 bg-muted/20 px-4 py-3">
              <p className="truncate text-sm font-medium">
                {removeTarget.room.display_name}
              </p>
              <p className="mt-0.5 truncate text-xs text-muted-foreground">
                {removeTarget.room.room_id}
              </p>
              {errorByChildId.get(removeTarget.room.room_id) && (
                <p className="mt-2 text-xs text-destructive">
                  {errorByChildId.get(removeTarget.room.room_id)}
                </p>
              )}
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={removeBusy}
              onClick={() => handleRemoveDialogOpenChange(false)}
            >
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
            <Button
              type="button"
              variant="destructive-outline"
              disabled={removeTarget === null || removeBusy}
              onClick={() => void handleConfirmRemove()}
            >
              {removeBusy && (
                <Loader2 className="h-4 w-4 animate-spin" />
              )}
              {removeBusy
                ? t("common.status.removing", {
                    defaultValue: "Removing…",
                  })
                : t("spaceSettings.contents.removeDialog.submit", {
                    defaultValue: "Remove",
                  })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AddSpaceChildrenDialog
        directChildIds={children.map((child) => child.room.room_id)}
        open={addOpen}
        parentSpace={space}
        onOpenChange={setAddOpen}
        onChildrenChanged={() => controller.reset(space.space_id)}
      />
    </div>
  );
}
