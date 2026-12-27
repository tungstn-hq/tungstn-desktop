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
import * as roomBridge from "@/core/bridge/rooms";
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
} from "../components/room-replacement-action";

export type RoomReplacementPreviewStatus = "idle" | "loading" | "ready" | "error";

export interface RoomReplacementState {
  action: RoomReplacementAction | undefined;
  previewStatus: RoomReplacementPreviewStatus;
  retryPreview: () => void;
}

interface PreviewOutcome {
  key: string;
  status: "ready" | "error";
  preview: RoomAccessPreview | null;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }
  return fallback;
}

export function useRoomReplacementState({
  clientId,
  successorRoomId,
  successorRoom,
}: {
  clientId: string;
  successorRoomId: string | null;
  successorRoom: RoomSummary | null;
}): RoomReplacementState {
  const { t } = useTranslation();
  const workspaceGen = useSyncExternalStore(subscribeWorkspaceGeneration, workspaceGeneration);
  const scopeKey =
    clientId && successorRoomId ? `${workspaceGen}\0${clientId}\0${successorRoomId}` : null;
  const isLocallyOpenable =
    successorRoom?.membership === "Joined" || successorRoom?.membership === "Invited";
  const isLocallyBanned = successorRoom?.membership === "Banned";

  const [previewState, setPreviewState] = useState<PreviewOutcome | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [pendingActions, setPendingActions] = useState<
    Record<string, RoomReplacementActionKind>
  >({});

  const matchedPreviewState = scopeKey && previewState?.key === scopeKey ? previewState : null;
  const preview = matchedPreviewState?.preview ?? null;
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

    if (isLocallyOpenable || isLocallyBanned) {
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

    void roomBridge.previewRoomByAddress(successorRoomId, clientId)
      .then((nextPreview) => {
        if (!isStillValid()) {
          return;
        }
        setPreviewState({ key: scopeKey, status: "ready", preview: nextPreview });
      })
      .catch(() => {
        if (!isStillValid()) {
          return;
        }
        setPreviewState({ key: scopeKey, status: "error", preview: null });
      });

    return () => {
      cancelled = true;
    };
  }, [clientId, isLocallyBanned, isLocallyOpenable, retryNonce, scopeKey, successorRoomId, workspaceGen]);

  const retryPreview = useCallback(() => {
    if (!scopeKey) {
      return;
    }
    setPreviewState((current) => (current?.key === scopeKey ? null : current));
    setRetryNonce((current) => current + 1);
  }, [scopeKey]);

  const resolvedKind = useMemo(
    () => (scopeKey ? resolveRoomReplacementActionKind(successorRoom, preview) : null),
    [preview, scopeKey, successorRoom],
  );
  const kind = isLocallyOpenable ? "open" : (pendingKind ?? resolvedKind);
  const pending = Boolean(!isLocallyOpenable && pendingKind);

  let previewStatus: RoomReplacementPreviewStatus = "idle";
  if (scopeKey) {
    if (isLocallyOpenable || isLocallyBanned || pendingKind) {
      previewStatus = "ready";
    } else if (matchedPreviewState) {
      previewStatus = matchedPreviewState.status;
    } else {
      previewStatus = "loading";
    }
  }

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
          const joinedId = await roomBridge.joinRoomByAddress(successorRoomId, clientId);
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
          const joinedRoom = await roomBridge.getRoom(clientId, joinedId).catch(() => null);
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
          await roomBridge.knockRoomByAddress(successorRoomId, clientId);
          if (!isSameWorkspace()) {
            return;
          }
          const refreshed = await roomBridge
            .previewRoomByAddress(successorRoomId, clientId)
            .catch(() => null);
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
          setPreviewState({ key: currentKey, status: "ready", preview: nextPreview });
          return;
        }

        await roomBridge.cancelKnockRequest(clientId, successorRoomId);
        if (!isSameWorkspace()) {
          return;
        }
        const existing = useRoomStore.getState().rooms.find(
          (entry) => entry.client_id === clientId && entry.room_id === successorRoomId,
        );
        if (existing?.membership === "Knocked") {
          useRoomStore.getState().removeRoom(clientId, successorRoomId);
        }
        const refreshed = await roomBridge
          .previewRoomByAddress(successorRoomId, clientId)
          .catch(() => null);
        if (!isSameWorkspace()) {
          return;
        }
        void useRoomStore.getState().fetchRooms(clientId);
        if (!isLatestAction() || activeKeyRef.current !== currentKey) {
          return;
        }
        previewGenerationRef.current += 1;
        const nextPreview = reconcilePreviewAfterCancelKnock(previousPreview, refreshed);
        setPreviewState(
          nextPreview
            ? { key: currentKey, status: "ready", preview: nextPreview }
            : { key: currentKey, status: "ready", preview: null },
        );
      } catch (error) {
        if (!isSameWorkspace() || activeKeyRef.current !== currentKey) {
          return;
        }
        if (isLatestAction() && !previewRef.current && previousPreview) {
          previewGenerationRef.current += 1;
          setPreviewState({ key: currentKey, status: "ready", preview: previousPreview });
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

  const action = useMemo(
    () => (kind ? { kind, pending, onAction: handleAction } : undefined),
    [handleAction, kind, pending],
  );

  return useMemo(
    () => ({ action, previewStatus, retryPreview }),
    [action, previewStatus, retryPreview],
  );
}

export function useRoomReplacementAction(params: {
  clientId: string;
  successorRoomId: string | null;
  successorRoom: RoomSummary | null;
}): RoomReplacementAction | undefined {
  return useRoomReplacementState(params).action;
}
