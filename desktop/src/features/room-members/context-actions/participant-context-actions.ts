import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { setRoomUserPowerLevel } from "@/core/bridge/rooms";
import { openOrCreateDirectMessage } from "@/features/direct-messages";
import { writeClipboardText } from "@/lib/clipboard";
import { useIgnoredUsersStore } from "@/stores/ignored-users-store";
import { workspaceGeneration } from "@/stores/workspace-generation";
import { useRoomStore } from "@/stores/room-store";
import type { ResolvedTag } from "../model/power-level-tags";

export interface ParticipantRoleChangeContext {
  roomId: string;
  currentLevel: number;
  actorLevel: number | null;
  actorIsCreator: boolean;
  options: readonly ResolvedTag[];
}

export interface ParticipantMenuTarget {
  clientId: string;
  userId: string;
  displayName: string | null;
  ownUserId: string | null;
  disabled?: boolean;
  roleChange?: ParticipantRoleChangeContext;
}

export interface PendingEqualPromotion {
  option: ResolvedTag;
  roleChange: ParticipantRoleChangeContext;
}

type RoleChangeListener = (
  clientId: string,
  roomId: string,
  userId: string,
  nextLevel: number,
) => void;
const roleChangeListeners = new Set<RoleChangeListener>();

export function useParticipantRoleChanges(listener: RoleChangeListener) {
  useEffect(() => {
    roleChangeListeners.add(listener);
    return () => { roleChangeListeners.delete(listener); };
  }, [listener]);
}

export function useParticipantContextActions(target: ParticipantMenuTarget) {
  const { t } = useTranslation();
  const setActiveRoom = useRoomStore((state) => state.setActiveRoom);
  const [ignoreDialogOpen, setIgnoreDialogOpen] = useState(false);
  const [ignorePending, setIgnorePending] = useState(false);
  const [directMessagePending, setDirectMessagePending] = useState(false);
  const [rolePending, setRolePending] = useState(false);
  const [pendingEqualPromotion, setPendingEqualPromotion] = useState<PendingEqualPromotion | null>(null);
  const isOtherUser = Boolean(target.ownUserId && target.ownUserId !== target.userId);
  const isIgnored = useIgnoredUsersStore((state) =>
    state.byClientId[target.clientId]?.users.some(
      (entry) => entry.user_id === target.userId,
    ) ?? false,
  );
  const ignoreUser = useIgnoredUsersStore((state) => state.ignoreUser);
  const unignoreUser = useIgnoredUsersStore((state) => state.unignoreUser);
  const actionsDisabled = Boolean(
    target.disabled || ignorePending || directMessagePending || rolePending,
  );

  const showError = (error: unknown) => {
    toast.error(t("timeline.members.errors.actionFailed", {
      defaultValue: "Participant action failed: {{error}}",
      error: error instanceof Error ? error.message : String(error),
    }));
  };

  const openDirectMessage = async () => {
    if (!isOtherUser || directMessagePending) return;
    const generation = workspaceGeneration();
    setDirectMessagePending(true);
    try {
      await openOrCreateDirectMessage({
        clientId: target.clientId,
        userId: target.userId,
        navigateToRoom: (roomId) => {
          if (workspaceGeneration() === generation) setActiveRoom(roomId);
        },
      });
    } catch (error) {
      showError(error);
    } finally {
      setDirectMessagePending(false);
    }
  };

  const applyRoleLevel = async (
    nextLevel: number,
    roleChangeOverride?: ParticipantRoleChangeContext,
  ) => {
    const change = roleChangeOverride ?? target.roleChange;
    if (!change || rolePending || nextLevel === change.currentLevel) return;
    setRolePending(true);
    try {
      await setRoomUserPowerLevel(
        target.clientId,
        change.roomId,
        target.userId,
        nextLevel,
      );
      setPendingEqualPromotion(null);
      for (const listener of roleChangeListeners) {
        listener(target.clientId, change.roomId, target.userId, nextLevel);
      }
    } catch (error) {
      showError(error);
    } finally {
      setRolePending(false);
    }
  };

  const requestRoleChange = async (option: ResolvedTag) => {
    const change = target.roleChange;
    if (!change || rolePending || option.level === null || option.level === change.currentLevel) {
      return;
    }
    const promotesToOwnLevel = !change.actorIsCreator
      && change.actorLevel !== null
      && option.level === change.actorLevel;
    if (promotesToOwnLevel) {
      setPendingEqualPromotion({ option, roleChange: change });
      return;
    }
    await applyRoleLevel(option.level, change);
  };

  const confirmEqualPromotion = async () => {
    if (!pendingEqualPromotion || pendingEqualPromotion.option.level === null) return;
    await applyRoleLevel(pendingEqualPromotion.option.level, pendingEqualPromotion.roleChange);
  };

  const confirmIgnore = async () => {
    if (!isOtherUser || ignorePending) return;
    setIgnorePending(true);
    try {
      await ignoreUser(target.clientId, target.userId);
      toast.success(t("ignoredUsers.status.ignored", {
        defaultValue: "Ignored {{userId}}",
        userId: target.userId,
      }));
      setIgnoreDialogOpen(false);
    } catch (error) {
      showError(error);
    } finally {
      setIgnorePending(false);
    }
  };

  const unignore = async () => {
    if (!isOtherUser || ignorePending) return;
    setIgnorePending(true);
    try {
      await unignoreUser(target.clientId, target.userId);
      toast.success(t("ignoredUsers.status.unignored", {
        defaultValue: "Unignored {{userId}}",
        userId: target.userId,
      }));
    } catch (error) {
      showError(error);
    } finally {
      setIgnorePending(false);
    }
  };

  return {
    actionsDisabled,
    confirmEqualPromotion,
    confirmIgnore,
    directMessagePending,
    ignoreDialogOpen,
    ignorePending,
    isIgnored,
    isOtherUser,
    openDirectMessage,
    pendingEqualPromotion,
    requestRoleChange,
    rolePending,
    setIgnoreDialogOpen,
    setPendingEqualPromotion,
    unignore,
    copyUserMxid: () => void writeClipboardText(target.userId).catch(() => {
      toast.error(t("common.errors.copyFailed", { defaultValue: "Could not copy to clipboard. Please try again." }));
    }),
  };
}
