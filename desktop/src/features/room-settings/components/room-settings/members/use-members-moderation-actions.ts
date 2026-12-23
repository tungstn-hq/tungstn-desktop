import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import * as roomBridge from "@/core/bridge/rooms";
import * as spaceBridge from "@/core/bridge/spaces";
import type { MemberInfo, RoomPowerLevelState, RoomPowerLevelUser } from "@/core/types";
import { memberEffectivePowerLevel, type TagContext } from "@/features/room-members";
import { workspaceGeneration } from "@/stores/workspace-generation";
import {
  isElevatedMember,
  isEqualLevelPromotion,
  memberDisplayName,
  memberRoleLabel,
  powerLevelWriteValue,
} from "../../../model/member-role-options";
import type { BulkProgressState, ModerationDialogState, RoleChoiceOption } from "./types";

interface UseMembersModerationActionsParams {
  clientId: string;
  roomId: string;
  kind: "room" | "space";
  levels: RoomPowerLevelState | null;
  tagContext: TagContext;
  overrides: ReadonlyMap<string, RoomPowerLevelUser>;
  isAnnouncement: boolean;
  runMemberAction: (userId: string, write: () => Promise<void>) => Promise<void>;
  runBatchAction: (userIds: readonly string[], write: () => Promise<void>) => Promise<void>;
  setSelectedIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  snapshotRowOrder: () => string[];
  recordRemovalForFocus: (removedIds: readonly string[], orderedIdsBefore: readonly string[]) => void;
  onBeforeOpenDialog?: (next: ModerationDialogState) => void;
}

export function useMembersModerationActions({
  clientId,
  roomId,
  kind,
  levels,
  tagContext,
  overrides,
  isAnnouncement,
  runMemberAction,
  runBatchAction,
  setSelectedIds,
  snapshotRowOrder,
  recordRemovalForFocus,
  onBeforeOpenDialog,
}: UseMembersModerationActionsParams) {
  const { t } = useTranslation();
  const mountedRef = useRef(true);
  const [dialog, setDialog] = useState<ModerationDialogState>(null);
  const [dialogPending, setDialogPending] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [bulkProgress, setBulkProgress] = useState<BulkProgressState | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const openDialog = useCallback((next: ModerationDialogState) => {
    if (next) onBeforeOpenDialog?.(next);
    setDialogError(null);
    setDialog(next);
  }, [onBeforeOpenDialog]);

  const closeDialog = useCallback(() => {
    setDialog(null);
    setDialogError(null);
  }, []);

  const applyRoleChangeNow = useCallback(async (
    userId: string,
    person: string,
    nextLevel: number,
    nextRoleName: string,
  ) => {
    setError(null);
    const writeLevel = powerLevelWriteValue(nextLevel, levels);
    try {
      await runMemberAction(userId, () =>
        roomBridge.setRoomUserPowerLevel(clientId, roomId, userId, writeLevel));
      toast.success(
        t("roomPeople.toast.roleChanged", {
          defaultValue: "Updated {{person}} to {{role}}",
          person,
          role: nextRoleName,
        }),
      );
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      throw cause;
    }
  }, [clientId, levels, roomId, runMemberAction, t]);

  const handleSelectRole = useCallback((member: MemberInfo, choice: RoleChoiceOption) => {
    const person = memberDisplayName(member);
    if (isEqualLevelPromotion(levels, choice.level)) {
      openDialog({
        kind: "promote-equal",
        member,
        nextLevel: choice.level,
        nextRoleName: choice.tag.name,
      });
      return;
    }
    void applyRoleChangeNow(member.user_id, person, choice.level, choice.tag.name).catch(() => undefined);
  }, [applyRoleChangeNow, levels, openDialog]);

  const handleUnmute = useCallback(async (userId: string, person: string) => {
    setError(null);
    const unmute = kind === "space" ? spaceBridge.unmuteSpaceUser : roomBridge.unmuteRoomUser;
    try {
      await runMemberAction(userId, () => unmute(clientId, roomId, userId));
      toast.success(
        kind === "space"
          ? t("roomPeople.toast.restored", { defaultValue: "Restored {{person}}", person })
          : t("roomPeople.toast.unmuted", { defaultValue: "Unmuted {{person}}", person }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [clientId, kind, roomId, runMemberAction, t]);

  const handleUnmuteRequest = useCallback((target: {
    userId: string;
    displayName: string | null;
    avatarUrl: string | null;
  }) => {
    if (kind === "room" && isAnnouncement) {
      openDialog({
        kind: "unmute-announcement",
        userId: target.userId,
        displayName: target.displayName,
        avatarUrl: target.avatarUrl,
      });
      return;
    }
    const person = memberDisplayName({ display_name: target.displayName, user_id: target.userId });
    void handleUnmute(target.userId, person);
  }, [handleUnmute, isAnnouncement, kind, openDialog]);

  const handleMuteRequest = useCallback((member: MemberInfo) => {
    if (kind === "space") return;
    const person = memberDisplayName(member);
    const explicit = overrides.get(member.user_id);
    const effective = memberEffectivePowerLevel(member, levels);
    const current = explicit?.power_level ?? effective.level ?? levels?.defaults.users_default ?? 0;

    if (isElevatedMember(current, levels)) {
      const resolvedTag = memberRoleLabel(member, tagContext, levels);
      openDialog({
        kind: "mute-elevated",
        member,
        currentRoleName: resolvedTag.name,
      });
      return;
    }

    setError(null);
    void runMemberAction(member.user_id, () =>
      roomBridge.muteRoomUser(clientId, roomId, member.user_id))
      .then(() => {
        toast.success(
          t("roomPeople.toast.muted", { defaultValue: "Muted {{person}}", person }),
          {
            action: {
              label: t("common.actions.undo", { defaultValue: "Undo" }),
              onClick: () => {
                void handleUnmute(member.user_id, person);
              },
            },
          },
        );
      })
      .catch((cause) => {
        setError(cause instanceof Error ? cause.message : String(cause));
      });
  }, [clientId, handleUnmute, kind, levels, openDialog, overrides, roomId, runMemberAction, t, tagContext]);

  const handleConfirmEqualPromotion = async (
    userId: string,
    person: string,
    level: number,
    roleName: string,
  ) => {
    setDialogPending(true);
    setDialogError(null);
    try {
      await applyRoleChangeNow(userId, person, level, roleName);
      setDialog(null);
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDialogPending(false);
    }
  };

  const handleConfirmMuteElevated = async (userId: string, person: string) => {
    setDialogPending(true);
    setDialogError(null);
    try {
      await runMemberAction(userId, () => roomBridge.muteRoomUser(clientId, roomId, userId));
      toast.success(t("roomPeople.toast.muted", { defaultValue: "Muted {{person}}", person }));
      setDialog(null);
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDialogPending(false);
    }
  };

  const handleConfirmUnmuteAnnouncement = async (userId: string, person: string) => {
    setDialogPending(true);
    setDialogError(null);
    try {
      await runMemberAction(userId, () => roomBridge.unmuteRoomUser(clientId, roomId, userId));
      toast.success(t("roomPeople.toast.unmuted", { defaultValue: "Unmuted {{person}}", person }));
      setDialog(null);
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDialogPending(false);
    }
  };

  const handleConfirmKick = async (
    userId: string,
    person: string,
    reason: string | null,
    isInviteRevoke: boolean,
  ) => {
    setDialogPending(true);
    setDialogError(null);
    const beforeOrder = snapshotRowOrder();
    const kick = kind === "space" ? spaceBridge.kickSpaceUser : roomBridge.kickRoomUser;
    try {
      await runMemberAction(userId, () => kick(clientId, roomId, userId, reason));
      recordRemovalForFocus([userId], beforeOrder);
      toast.success(
        isInviteRevoke
          ? t("roomPeople.toast.revokedInvite", { defaultValue: "Revoked invite for {{person}}", person })
          : t("roomPeople.toast.removed", { defaultValue: "Removed {{person}}", person }),
      );
      setDialog(null);
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDialogPending(false);
    }
  };

  const handleConfirmBan = async (userId: string, person: string, reason: string | null) => {
    setDialogPending(true);
    setDialogError(null);
    const beforeOrder = snapshotRowOrder();
    const ban = kind === "space" ? spaceBridge.banSpaceUser : roomBridge.banRoomUser;
    try {
      await runMemberAction(userId, () => ban(clientId, roomId, userId, reason));
      recordRemovalForFocus([userId], beforeOrder);
      toast.success(t("roomPeople.toast.banned", { defaultValue: "Banned {{person}}", person }));
      setDialog(null);
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDialogPending(false);
    }
  };

  const handleConfirmUnban = async (userId: string, person: string) => {
    setDialogPending(true);
    setDialogError(null);
    const beforeOrder = snapshotRowOrder();
    const unban = kind === "space" ? spaceBridge.unbanSpaceUser : roomBridge.unbanRoomUser;
    try {
      await runMemberAction(userId, () => unban(clientId, roomId, userId));
      recordRemovalForFocus([userId], beforeOrder);
      toast.success(t("roomPeople.toast.unbanned", { defaultValue: "Unbanned {{person}}", person }));
      setDialog(null);
    } catch (cause) {
      setDialogError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setDialogPending(false);
    }
  };

  // Strict sequential bulk runner (prevents m.room.power_levels read-modify-write races and M_LIMIT_EXCEEDED).
  const executeBulkSequential = async (params: {
    userIds: string[];
    removesRows?: boolean;
    progressLabel: (current: number, total: number) => string;
    runOne: (userId: string) => Promise<void>;
    successToast: (count: number) => string;
    partialToast: (succeeded: number, total: number, failed: number) => string;
  }) => {
    const { userIds, removesRows = false, progressLabel, runOne, successToast, partialToast } = params;
    const startGeneration = workspaceGeneration();
    const isCancelled = () => !mountedRef.current || workspaceGeneration() !== startGeneration;
    const beforeOrder = removesRows ? snapshotRowOrder() : [];

    setDialogPending(true);
    setDialogError(null);
    setError(null);

    const succeeded: string[] = [];
    const failed: Array<{ userId: string; message: string }> = [];

    try {
      await runBatchAction(userIds, async () => {
        for (let index = 0; index < userIds.length; index += 1) {
          if (isCancelled()) break;
          const userId = userIds[index]!;
          setBulkProgress({
            current: index + 1,
            total: userIds.length,
            label: progressLabel(index + 1, userIds.length),
          });
          try {
            await runOne(userId);
            succeeded.push(userId);
          } catch (cause) {
            failed.push({
              userId,
              message: cause instanceof Error ? cause.message : String(cause),
            });
          }
        }
      });

      if (isCancelled()) return;

      if (removesRows && succeeded.length > 0) {
        recordRemovalForFocus(succeeded, beforeOrder);
      }

      if (failed.length === 0) {
        toast.success(successToast(succeeded.length));
        setSelectedIds(new Set());
        setDialog(null);
        return;
      }

      setSelectedIds(new Set(failed.map((entry) => entry.userId)));

      const firstError = failed[0];
      const failureSummary = failed.length === 1 && firstError
        ? `${firstError.userId}: ${firstError.message}`
        : failed.map((entry) => `${entry.userId} (${entry.message})`).join("; ");

      if (succeeded.length > 0) {
        const message = partialToast(succeeded.length, userIds.length, failed.length);
        toast.warning(message);
        setError(`${message} — ${failureSummary}`);
        setDialog(null);
      } else {
        setDialogError(failureSummary);
      }
    } catch (cause) {
      if (!isCancelled()) {
        setDialogError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (mountedRef.current) {
        setDialogPending(false);
        setBulkProgress(null);
      }
    }
  };

  const handleConfirmBulkRole = async (userIds: string[], level: number, roleName: string) => {
    const writeLevel = powerLevelWriteValue(level, levels);
    await executeBulkSequential({
      userIds,
      progressLabel: (current, total) =>
        t("roomPeople.bulk.progress.role", {
          defaultValue: "Updating {{current}} of {{total}}…",
          current,
          total,
        }),
      runOne: (userId) => roomBridge.setRoomUserPowerLevel(clientId, roomId, userId, writeLevel),
      successToast: (count) =>
        t("roomPeople.bulk.toast.roleAll", {
          defaultValue_one: "Updated {{count}} person to {{role}}",
          defaultValue_other: "Updated {{count}} people to {{role}}",
          count,
          role: roleName,
        }),
      partialToast: (succeeded, total, failed) =>
        t("roomPeople.bulk.toast.rolePartial", {
          defaultValue: "Updated {{succeeded}} of {{total}} people ({{failed}} failed)",
          succeeded,
          total,
          failed,
        }),
    });
  };

  const handleConfirmBulkMute = async (userIds: string[]) => {
    await executeBulkSequential({
      userIds,
      progressLabel: (current, total) =>
        t("roomPeople.bulk.progress.mute", {
          defaultValue: "Muting {{current}} of {{total}}…",
          current,
          total,
        }),
      runOne: (userId) => roomBridge.muteRoomUser(clientId, roomId, userId),
      successToast: (count) =>
        t("roomPeople.bulk.toast.muteAll", {
          defaultValue_one: "Muted {{count}} person",
          defaultValue_other: "Muted {{count}} people",
          count,
        }),
      partialToast: (succeeded, total, failed) =>
        t("roomPeople.bulk.toast.mutePartial", {
          defaultValue: "Muted {{succeeded}} of {{total}} people ({{failed}} failed)",
          succeeded,
          total,
          failed,
        }),
    });
  };

  const handleConfirmBulkUnmute = async (userIds: string[]) => {
    const unmute = kind === "space" ? spaceBridge.unmuteSpaceUser : roomBridge.unmuteRoomUser;
    await executeBulkSequential({
      userIds,
      removesRows: true,
      progressLabel: (current, total) =>
        kind === "space"
          ? t("roomPeople.bulk.progress.restore", {
              defaultValue: "Restoring {{current}} of {{total}}…",
              current,
              total,
            })
          : t("roomPeople.bulk.progress.unmute", {
              defaultValue: "Unmuting {{current}} of {{total}}…",
              current,
              total,
            }),
      runOne: (userId) => unmute(clientId, roomId, userId),
      successToast: (count) =>
        kind === "space"
          ? t("roomPeople.bulk.toast.restoreAll", {
              defaultValue_one: "Restored {{count}} person",
              defaultValue_other: "Restored {{count}} people",
              count,
            })
          : t("roomPeople.bulk.toast.unmuteAll", {
              defaultValue_one: "Unmuted {{count}} person",
              defaultValue_other: "Unmuted {{count}} people",
              count,
            }),
      partialToast: (succeeded, total, failed) =>
        kind === "space"
          ? t("roomPeople.bulk.toast.restorePartial", {
              defaultValue: "Restored {{succeeded}} of {{total}} people ({{failed}} failed)",
              succeeded,
              total,
              failed,
            })
          : t("roomPeople.bulk.toast.unmutePartial", {
              defaultValue: "Unmuted {{succeeded}} of {{total}} people ({{failed}} failed)",
              succeeded,
              total,
              failed,
            }),
    });
  };

  const handleConfirmBulkKick = async (
    userIds: string[],
    reason: string | null,
    isInviteRevoke: boolean,
  ) => {
    const kick = kind === "space" ? spaceBridge.kickSpaceUser : roomBridge.kickRoomUser;
    await executeBulkSequential({
      userIds,
      removesRows: true,
      progressLabel: (current, total) =>
        isInviteRevoke
          ? t("roomPeople.bulk.progress.revoke", {
              defaultValue: "Revoking {{current}} of {{total}}…",
              current,
              total,
            })
          : t("roomPeople.bulk.progress.remove", {
              defaultValue: "Removing {{current}} of {{total}}…",
              current,
              total,
            }),
      runOne: (userId) => kick(clientId, roomId, userId, reason),
      successToast: (count) =>
        isInviteRevoke
          ? t("roomPeople.bulk.toast.revokeAll", {
              defaultValue_one: "Revoked {{count}} invite",
              defaultValue_other: "Revoked {{count}} invites",
              count,
            })
          : t("roomPeople.bulk.toast.removeAll", {
              defaultValue_one: "Removed {{count}} person",
              defaultValue_other: "Removed {{count}} people",
              count,
            }),
      partialToast: (succeeded, total, failed) =>
        isInviteRevoke
          ? t("roomPeople.bulk.toast.revokePartial", {
              defaultValue: "Revoked {{succeeded}} of {{total}} invites ({{failed}} failed)",
              succeeded,
              total,
              failed,
            })
          : t("roomPeople.bulk.toast.removePartial", {
              defaultValue: "Removed {{succeeded}} of {{total}} people ({{failed}} failed)",
              succeeded,
              total,
              failed,
            }),
    });
  };

  const handleConfirmBulkBan = async (userIds: string[], reason: string | null) => {
    const ban = kind === "space" ? spaceBridge.banSpaceUser : roomBridge.banRoomUser;
    await executeBulkSequential({
      userIds,
      removesRows: true,
      progressLabel: (current, total) =>
        t("roomPeople.bulk.progress.ban", {
          defaultValue: "Banning {{current}} of {{total}}…",
          current,
          total,
        }),
      runOne: (userId) => ban(clientId, roomId, userId, reason),
      successToast: (count) =>
        t("roomPeople.bulk.toast.banAll", {
          defaultValue_one: "Banned {{count}} person",
          defaultValue_other: "Banned {{count}} people",
          count,
        }),
      partialToast: (succeeded, total, failed) =>
        t("roomPeople.bulk.toast.banPartial", {
          defaultValue: "Banned {{succeeded}} of {{total}} people ({{failed}} failed)",
          succeeded,
          total,
          failed,
        }),
    });
  };

  const handleConfirmBulkUnban = async (userIds: string[]) => {
    const unban = kind === "space" ? spaceBridge.unbanSpaceUser : roomBridge.unbanRoomUser;
    await executeBulkSequential({
      userIds,
      removesRows: true,
      progressLabel: (current, total) =>
        t("roomPeople.bulk.progress.unban", {
          defaultValue: "Unbanning {{current}} of {{total}}…",
          current,
          total,
        }),
      runOne: (userId) => unban(clientId, roomId, userId),
      successToast: (count) =>
        t("roomPeople.bulk.toast.unbanAll", {
          defaultValue_one: "Unbanned {{count}} person",
          defaultValue_other: "Unbanned {{count}} people",
          count,
        }),
      partialToast: (succeeded, total, failed) =>
        t("roomPeople.bulk.toast.unbanPartial", {
          defaultValue: "Unbanned {{succeeded}} of {{total}} people ({{failed}} failed)",
          succeeded,
          total,
          failed,
        }),
    });
  };

  return {
    dialog,
    dialogPending,
    dialogError,
    bulkProgress,
    error,
    setError,
    openDialog,
    closeDialog,
    handleSelectRole,
    handleUnmute,
    handleUnmuteRequest,
    handleMuteRequest,
    handleConfirmEqualPromotion,
    handleConfirmMuteElevated,
    handleConfirmUnmuteAnnouncement,
    handleConfirmKick,
    handleConfirmBan,
    handleConfirmUnban,
    handleConfirmBulkRole,
    handleConfirmBulkMute,
    handleConfirmBulkUnmute,
    handleConfirmBulkKick,
    handleConfirmBulkBan,
    handleConfirmBulkUnban,
  };
}
