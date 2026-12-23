import type { TFunction } from "i18next";
import {
  Hash,
  Loader2,
  LockKeyhole,
  Network,
  Users,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { StatusPanel } from "@/components/ui/status-panel";
import * as roomBridge from "@/core/bridge/rooms";
import { RoomType } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { colorForSpaceEntityId } from "../../model/space-page";
import {
  spaceBranchRoomAddress,
  spaceContentsAccessStatus,
  spaceContentsAction,
  type SpaceContentsAccessStatus,
  type SpaceContentsAction,
} from "../model/space-contents-action";
import type { VisibleSpaceRoomRow } from "../model/visible-space-rows";

const MEMBERSHIP_WAIT_MS = 12_000;

function waitForJoinedMembership(
  kind: "room" | "space",
  clientId: string,
  roomId: string,
): Promise<void> {
  const currentMembership = () => {
    if (kind === "space") {
      return useSpaceStore
        .getState()
        .spaces
        .find(
          (space) =>
            space.client_id === clientId && space.space_id === roomId,
        )?.membership;
    }
    return useRoomStore
      .getState()
      .rooms
      .find(
        (room) => room.client_id === clientId && room.room_id === roomId,
      )?.membership;
  };

  if (currentMembership() === "Joined") return Promise.resolve();

  return new Promise((resolve, reject) => {
    let unsubscribe: () => void = () => undefined;
    const timer = window.setTimeout(() => {
      unsubscribe();
      reject(new Error("The SDK has not reported the joined session yet."));
    }, MEMBERSHIP_WAIT_MS);
    const finishIfJoined = () => {
      if (currentMembership() !== "Joined") return;
      window.clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    unsubscribe =
      kind === "space"
        ? useSpaceStore.subscribe(finishIfJoined)
        : useRoomStore.subscribe(finishIfJoined);
    finishIfJoined();
  });
}

function joinRuleLabel(
  joinRule: VisibleSpaceRoomRow["room"]["join_rule"],
  action: SpaceContentsAction,
  t: TFunction,
): string {
  switch (joinRule) {
    case "Public":
      return t("spaces.contents.preview.joinRules.public", {
        defaultValue: "Public",
      });
    case "Knock":
      return t("spaces.contents.preview.joinRules.knock", {
        defaultValue: "Request to join",
      });
    case "KnockRestricted":
      return action === "join"
        ? t("spaces.contents.preview.joinRules.restricted", {
            defaultValue: "Restricted",
          })
        : t("spaces.contents.preview.joinRules.knockRestricted", {
            defaultValue: "Restricted or request to join",
          });
    case "Restricted":
      return t("spaces.contents.preview.joinRules.restricted", {
        defaultValue: "Restricted",
      });
    case "Invite":
      return t("spaces.contents.preview.joinRules.inviteOnly", {
        defaultValue: "Invite only",
      });
    case "Private":
      return t("spaces.contents.preview.joinRules.private", {
        defaultValue: "Private",
      });
    case "Custom":
    case "Unknown":
      return t("spaces.contents.preview.joinRules.limited", {
        defaultValue: "Limited access",
      });
  }
}

function readOnlyStatusNotice(
  status: SpaceContentsAccessStatus,
  isSpace: boolean,
  t: TFunction,
): string {
  switch (status) {
    case "inviteOnly":
      return isSpace
        ? t("spaces.contents.preview.notices.inviteOnlySpace", {
            defaultValue:
              "This space is invite-only. Ask a moderator for an invite.",
          })
        : t("spaces.contents.preview.notices.inviteOnlyRoom", {
            defaultValue:
              "This room is invite-only. Ask a moderator for an invite.",
          });
    case "private":
      return isSpace
        ? t("spaces.contents.preview.notices.privateSpace", {
            defaultValue:
              "This space is private and cannot be joined directly.",
          })
        : t("spaces.contents.preview.notices.privateRoom", {
            defaultValue:
              "This room is private and cannot be joined directly.",
          });
    case "restricted":
      return t("spaces.contents.preview.notices.restricted", {
        defaultValue:
          "Joining requires membership in an allowed space or room.",
      });
    case "requested":
      return t("spaces.contents.preview.notices.requested", {
        defaultValue:
          "Your request to join is pending moderator approval.",
      });
    case "banned":
      return isSpace
        ? t("spaces.contents.preview.notices.bannedSpace", {
            defaultValue: "You are banned from this space.",
          })
        : t("spaces.contents.preview.notices.bannedRoom", {
            defaultValue: "You are banned from this room.",
          });
    case "limited":
      return isSpace
        ? t("spaces.contents.preview.notices.limitedSpace", {
            defaultValue:
              "Access details are unavailable, so this space cannot be joined from here.",
          })
        : t("spaces.contents.preview.notices.limitedRoom", {
            defaultValue:
              "Access details are unavailable, so this room cannot be joined from here.",
          });
  }
}

export function SpaceJoinPreviewDialog({
  clientId,
  joinedRoomIds,
  onCloseAutoFocus,
  onJoined,
  onKnocked,
  onOpenChange,
  open,
  row,
}: {
  clientId: string;
  joinedRoomIds?: ReadonlySet<string>;
  onCloseAutoFocus?: (event: Event) => void;
  onJoined: (row: VisibleSpaceRoomRow, joinedRoomId: string) => void;
  onKnocked: (row: VisibleSpaceRoomRow) => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  row: VisibleSpaceRoomRow | null;
}) {
  const { t } = useTranslation();
  const fetchRooms = useRoomStore((state) => state.fetchRooms);
  const fetchSpaces = useSpaceStore((state) => state.fetchSpaces);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setPending(false);
      setError(null);
    }
  }, [open, row?.key]);

  if (!row) return null;
  const isSpace = row.room.room_type === RoomType.Space;
  const action = spaceContentsAction(row.room, joinedRoomIds);
  const accessStatus = spaceContentsAccessStatus(row.room, joinedRoomIds);
  const canSubmit =
    action === "join" || action === "knock" || action === "invite";
  let submitLabel: string = t("spaces.contents.preview.join", {
    defaultValue: "Join",
  });
  if (action === "knock") {
    submitLabel = t("spaces.contents.preview.request", {
      defaultValue: "Request to join",
    });
  } else if (action === "invite") {
    submitLabel = t("spaces.contents.preview.acceptInvite", {
      defaultValue: "Accept invite",
    });
  }

  const submit = async () => {
    if (!canSubmit || pending) return;
    setPending(true);
    setError(null);
    try {
      if (action === "knock") {
        await roomBridge.knockRoomByAddress(
          spaceBranchRoomAddress(row.room),
          clientId,
        );
        onKnocked(row);
        onOpenChange(false);
        return;
      }

      const joinedRoomId =
        action === "invite"
          ? row.room.room_id
          : await roomBridge.joinRoomByAddress(
              spaceBranchRoomAddress(row.room),
              clientId,
            );
      if (action === "invite") {
        await roomBridge.acceptInvite(clientId, row.room.room_id);
      }

      if (isSpace) {
        await fetchSpaces(clientId);
        await waitForJoinedMembership("space", clientId, joinedRoomId);
      } else {
        await fetchRooms(clientId);
        await waitForJoinedMembership("room", clientId, joinedRoomId);
      }
      onJoined(row, joinedRoomId);
      onOpenChange(false);
    } catch (submitError) {
      setError(
        submitError instanceof Error
          ? submitError.message
          : String(submitError),
      );
    } finally {
      setPending(false);
    }
  };

  const readOnlyNoticeVariant = accessStatus === "banned" ? "error" : "info";
  const submitButtonContent = pending
    ? (
        <>
          <Loader2 className="mr-1.5 h-4 w-4 animate-spin motion-reduce:animate-none" />
          {t("spaces.contents.preview.working", {
            defaultValue: "Working…",
          })}
        </>
      )
    : submitLabel;
  const footerContent = canSubmit
    ? (
        <>
          <Button
            type="button"
            variant="ghost"
            disabled={pending}
            onClick={() => onOpenChange(false)}
          >
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </Button>
          <Button type="button" disabled={pending} onClick={submit}>
            {submitButtonContent}
          </Button>
        </>
      )
    : (
        <Button
          type="button"
          variant="outline"
          onClick={() => onOpenChange(false)}
        >
          {t("common.actions.close", { defaultValue: "Close" })}
        </Button>
      );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[calc(100dvh-2rem)] max-w-md flex-col overflow-hidden"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader className="shrink-0">
          <div className="flex min-w-0 items-center gap-3">
            <Avatar
              src={row.room.avatar_url}
              fallback={row.room.display_name}
              fallbackColor={colorForSpaceEntityId(row.room.room_id)}
              alt={row.room.display_name}
              clientId={clientId}
              size="xl"
              shape={isSpace ? "square" : "round"}
            />
            <div className="min-w-0">
              <DialogTitle className="truncate">
                {row.room.display_name}
              </DialogTitle>
              <DialogDescription className="truncate">
                {row.room.canonical_alias ?? row.room.room_id}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {row.room.topic ? (
            <p className="mb-4 whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground wrap-anywhere">
              {row.room.topic}
            </p>
          ) : null}

          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5">
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {isSpace
                  ? <Network className="h-3.5 w-3.5" />
                  : <Hash className="h-3.5 w-3.5" />}
                {isSpace
                  ? t("spaces.contents.preview.space", {
                      defaultValue: "Space",
                    })
                  : t("spaces.contents.preview.room", {
                      defaultValue: "Room",
                    })}
              </span>
              <p className="mt-1 text-sm font-medium">
                {isSpace
                  ? t("spaces.contents.preview.children", {
                      count: row.room.children_count,
                      defaultValue: "{{count}} children",
                    })
                  : t("spaces.contents.preview.conversation", {
                      defaultValue: "Conversation",
                    })}
              </p>
            </div>
            <div className="rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5">
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Users className="h-3.5 w-3.5" />
                {t("spaces.contents.preview.members", {
                  defaultValue: "Members",
                })}
              </span>
              <p className="mt-1 text-sm font-medium">
                {row.room.num_joined_members}
              </p>
            </div>
            <div className="col-span-2 rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5">
              <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <LockKeyhole className="h-3.5 w-3.5" />
                {t("spaces.contents.preview.access", {
                  defaultValue: "Access",
                })}
              </span>
              <p className="mt-1 text-sm font-medium">
                {joinRuleLabel(row.room.join_rule, action, t)}
              </p>
            </div>
          </div>

          {!canSubmit && accessStatus !== null ? (
            <StatusPanel
              variant={readOnlyNoticeVariant}
              className="mt-4 rounded-xl"
            >
              {readOnlyStatusNotice(accessStatus, isSpace, t)}
            </StatusPanel>
          ) : null}

          {error ? (
            <div
              className="mt-4 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive wrap-anywhere"
              role="alert"
            >
              {error}
            </div>
          ) : null}
        </div>

        <DialogFooter className="mt-5 shrink-0">
          {footerContent}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
