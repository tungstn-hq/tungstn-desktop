import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  cancelKnockRequest,
  getRoom,
  joinRoomByAddress,
  knockRoomByAddress,
  previewRoomByAddress,
} from "@/core/bridge/rooms";
import type { RoomAccessPreview, RoomSummary } from "@/core/types";
import { openConversation } from "@/features/navigation";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import {
  subscribeWorkspaceGeneration,
  workspaceGeneration,
} from "@/stores/workspace-generation";
import {
  reconcilePreviewAfterCancelKnock,
  reconcilePreviewAfterKnock,
  resolveRoomReplacementActionKind,
  type RoomReplacementAction,
  type RoomReplacementActionKind,
} from "../room-replacement-action";

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return fallback;
}

export function useRoomReplacementAction({
  clientId,
  successorRoomId,
  successorRoom,
}: {
  clientId: string;
  successorRoomId: string | null;
  successorRoom: RoomSummary | null;
}): RoomReplacementAction | undefined {
  const { t } = useTranslation();
  const workspaceGen = useSyncExternalStore(subscribeWorkspaceGeneration, workspaceGeneration);
  const scopeKey =
    clientId && successorRoomId ? `${workspaceGen}\0${clientId}\0${successorRoomId}` : null;
  const isLocallyOpenable =
    successorRoom?.membership === "Joined" || successorRoom?.membership === "Invited";

  const [previewState, setPreviewState] = useState<{
    key: string;
    preview: RoomAccessPreview;
  } | null>(null);
  const [pendingActions, setPendingActions] = useState<
    Record<string, RoomReplacementActionKind>
  >({});

  const preview = scopeKey && previewState?.key === scopeKey ? previewState.preview : null;
  const pendingKind = scopeKey ? pendingActions[scopeKey] : undefined;

  const activeKeyRef = useRef<string | null>(scopeKey);
  const previewRef = useRef<RoomAccessPreview | null>(preview);
  const previewGenerationRef = useRef(0);
  const actionGenerationByKeyRef = useRef(new Map<string, number>());
  const submittingKeysRef = useRef(new Set<string>());

  previewRef.current = preview;

  useEffect(() => {
    activeKeyRef.current = scopeKey;
    return () => {
      if (activeKeyRef.current === scopeKey) {
        activeKeyRef.current = null;
      }
    };
  }, [scopeKey]);

  useEffect(() => {
    if (!scopeKey || !clientId || !successorRoomId) {
      return;
    }

    if (isLocallyOpenable) {
      setPreviewState((current) => (current?.key === scopeKey ? null : current));
      return;
    }

    if (submittingKeysRef.current.has(scopeKey)) {
      return;
    }

    let cancelled = false;
    const startedWorkspaceGen = workspaceGen;
    const startedActionGen = actionGenerationByKeyRef.current.get(scopeKey) ?? 0;
    const previewGen = ++previewGenerationRef.current;

    const isStillValid = () =>
      !cancelled
      && activeKeyRef.current === scopeKey
      && workspaceGeneration() === startedWorkspaceGen
      && previewGenerationRef.current === previewGen
      && !submittingKeysRef.current.has(scopeKey)
      && (actionGenerationByKeyRef.current.get(scopeKey) ?? 0) === startedActionGen;

    void previewRoomByAddress(successorRoomId, clientId)
      .then((nextPreview) => {
        if (!isStillValid()) {
          return;
        }
        setPreviewState({ key: scopeKey, preview: nextPreview });
      })
      .catch(() => {
        if (!isStillValid()) {
          return;
        }
        setPreviewState((current) => (current?.key === scopeKey ? null : current));
      });

    return () => {
      cancelled = true;
    };
  }, [clientId, isLocallyOpenable, scopeKey, successorRoomId, workspaceGen]);

  const resolvedKind = useMemo(
    () => (scopeKey ? resolveRoomReplacementActionKind(successorRoom, preview) : null),
    [preview, scopeKey, successorRoom],
  );
  const kind = isLocallyOpenable ? "open" : (pendingKind ?? resolvedKind);
  const pending = Boolean(!isLocallyOpenable && pendingKind);

  const handleAction = useCallback(() => {
    if (!scopeKey || !clientId || !successorRoomId || !kind) {
      return;
    }

    if (kind === "open") {
      if (!isLocallyOpenable && useClientStore.getState().activeClientId === clientId) {
        void useRoomStore.getState().fetchRooms(clientId);
      }
      openConversation(clientId, successorRoomId, undefined, "room");
      return;
    }

    if (submittingKeysRef.current.has(scopeKey)) {
      return;
    }

    const currentKey = scopeKey;
    const startedWorkspaceGen = workspaceGen;
    const previousPreview = previewRef.current;
    const actionGen = (actionGenerationByKeyRef.current.get(currentKey) ?? 0) + 1;
    actionGenerationByKeyRef.current.set(currentKey, actionGen);
    submittingKeysRef.current.add(currentKey);
    previewGenerationRef.current += 1;
    setPendingActions((current) => ({ ...current, [currentKey]: kind }));

    const isSameWorkspace = () =>
      workspaceGeneration() === startedWorkspaceGen
      && useClientStore.getState().activeClientId === clientId;

    const isLatestAction = () =>
      actionGenerationByKeyRef.current.get(currentKey) === actionGen;

    void (async () => {
      try {
        if (kind === "join") {
          const joinedId = await joinRoomByAddress(successorRoomId, clientId);
          if (!isSameWorkspace()) {
            return;
          }
          await Promise.all([
            useRoomStore.getState().fetchRooms(clientId),
            useSpaceStore.getState().fetchSpaces(clientId),
          ]);
          if (!isSameWorkspace()) {
            return;
          }
          const joinedRoom = await getRoom(clientId, joinedId).catch(() => null);
          if (!isSameWorkspace()) {
            return;
          }
          if (joinedRoom) {
            useRoomStore.getState().upsertRoom(joinedRoom);
          }
          if (activeKeyRef.current !== currentKey) {
            return;
          }
          openConversation(clientId, joinedId, undefined, "room");
          return;
        }

        if (kind === "knock") {
          await knockRoomByAddress(successorRoomId, clientId);
          if (!isSameWorkspace()) {
            return;
          }
          const refreshed = await previewRoomByAddress(successorRoomId, clientId).catch(() => null);
          if (!isSameWorkspace()) {
            return;
          }
          void useRoomStore.getState().fetchRooms(clientId);
          if (!isLatestAction() || activeKeyRef.current !== currentKey) {
            return;
          }
          previewGenerationRef.current += 1;
          const nextPreview = reconcilePreviewAfterKnock(
            previousPreview,
            refreshed,
            clientId,
            successorRoomId,
          );
          setPreviewState({ key: currentKey, preview: nextPreview });
          return;
        }

        await cancelKnockRequest(clientId, successorRoomId);
        if (!isSameWorkspace()) {
          return;
        }
        const existing = useRoomStore.getState().rooms.find(
          (entry) => entry.client_id === clientId && entry.room_id === successorRoomId,
        );
        if (existing?.membership === "Knocked") {
          useRoomStore.getState().removeRoom(clientId, successorRoomId);
        }
        const refreshed = await previewRoomByAddress(successorRoomId, clientId).catch(() => null);
        if (!isSameWorkspace()) {
          return;
        }
        void useRoomStore.getState().fetchRooms(clientId);
        if (!isLatestAction() || activeKeyRef.current !== currentKey) {
          return;
        }
        previewGenerationRef.current += 1;
        const nextPreview = reconcilePreviewAfterCancelKnock(previousPreview, refreshed);
        setPreviewState(nextPreview ? { key: currentKey, preview: nextPreview } : null);
      } catch (error) {
        if (!isSameWorkspace() || activeKeyRef.current !== currentKey) {
          return;
        }
        if (isLatestAction() && !previewRef.current && previousPreview) {
          previewGenerationRef.current += 1;
          setPreviewState({ key: currentKey, preview: previousPreview });
        }
        if (kind === "join") {
          toast.error(
            errorMessage(
              error,
              t("timeline.upgrade.oldRoom.joinFailed", {
                defaultValue: "Couldn’t join the replacement room.",
              }),
            ),
          );
        } else if (kind === "knock") {
          toast.error(
            errorMessage(
              error,
              t("timeline.upgrade.oldRoom.requestFailed", {
                defaultValue: "Couldn’t request access to the replacement room.",
              }),
            ),
          );
        } else {
          toast.error(
            errorMessage(
              error,
              t("timeline.upgrade.oldRoom.cancelRequestFailed", {
                defaultValue: "Couldn’t cancel the access request.",
              }),
            ),
          );
        }
      } finally {
        if (isLatestAction()) {
          submittingKeysRef.current.delete(currentKey);
        }
        setPendingActions((current) => {
          if (!(currentKey in current)) {
            return current;
          }
          const next = { ...current };
          delete next[currentKey];
          return next;
        });
      }
    })();
  }, [clientId, isLocallyOpenable, kind, scopeKey, successorRoomId, t, workspaceGen]);

  return useMemo(
    () => (kind ? { kind, pending, onAction: handleAction } : undefined),
    [handleAction, kind, pending],
  );
}
