import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as roomBridge from "@/core/bridge/rooms";
import type { RoomAccessPreview } from "@/core/types";
import { focusLocalRoomOrSpace, useJoinOperationStore } from "@/features/navigation";
import { homeserverFromClientId } from "@/lib/matrix-address";
import {
  classifyJoinPreview,
  classifyRoomAddress,
  classifyRoomJoinError,
  findLocalRoomAccessPreview,
  resolveJoinTargetDisplayName,
  type JoinPreviewKind,
  type RoomJoinErrorDescriptor,
} from "@/lib/room-join";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import type { ComposerPrimaryAction } from "../composer-action-buttons";
import type { ComposerJoinPreviewStripState } from "../composer-join-preview-strip";
import type {
  SlashCommandParameterRenderMetadataMap,
  SlashCommandParameterTone,
} from "../composer-slash-command-input";
import {
  defaultSlashCommandController,
  type SlashCommandDraft,
} from "../composer-slash-commands";

const JOIN_PREVIEW_DEBOUNCE_MS = 250;
const JOIN_PREVIEW_SLOW_MS = 2_500;

type JoinCommandPreviewState =
  | { status: "idle"; key: null }
  | {
    status: "loading";
    key: string;
    clientId: string;
    roomAddress: string;
    serverName: string | null;
  }
  | {
    status: "valid";
    key: string;
    clientId: string;
    roomAddress: string;
    preview: RoomAccessPreview;
    source: "local" | "remote";
  }
  | {
    status: "invalid";
    key: string;
    clientId: string;
    roomAddress: string;
    error: RoomJoinErrorDescriptor;
  };

function getJoinPreviewKey(clientId: string, roomAddress: string): string {
  return JSON.stringify([clientId, roomAddress]);
}

function getPreviewChipTone(kind: JoinPreviewKind): SlashCommandParameterTone {
  switch (kind) {
    case "joinable":
      return "success";
    case "already-joined":
    case "invited":
    case "knock-pending":
      return "info";
    case "knockable":
    case "blocked-invite":
    case "blocked-restricted":
      return "warning";
    case "banned":
      return "destructive";
    case "limited":
      return "neutral";
  }
}

export interface UseComposerJoinPreviewArgs {
  clientId: string;
  roomId: string;
  text: string;
  slashCommandDraft: SlashCommandDraft | null;
  onValueChange: (nextValue: string, nextCursorPosition: number) => void;
  onOpenJoinDialog: (address: string) => void;
  previewRoomByAddress?: (address: string, clientId?: string | null) => Promise<RoomAccessPreview>;
}

export interface UseComposerJoinPreviewResult {
  isJoinCommand: boolean;
  canSubmit: boolean;
  primaryAction: ComposerPrimaryAction | null;
  parameterMetadata: SlashCommandParameterRenderMetadataMap | undefined;
  stripState: ComposerJoinPreviewStripState | null;
  dismissStrip: () => boolean;
  retryPreview: () => void;
  tryCompleteHomeserverWithTab: () => boolean;
  handleShiftSubmit: () => boolean;
  submitJoin: (options?: { forceJoin?: boolean }) => boolean;
}

export function useComposerJoinPreview({
  clientId,
  roomId,
  text,
  slashCommandDraft,
  onValueChange,
  onOpenJoinDialog,
  previewRoomByAddress = roomBridge.previewRoomByAddress,
}: UseComposerJoinPreviewArgs): UseComposerJoinPreviewResult {
  const { t } = useTranslation();
  const isJoinCommand = slashCommandDraft?.command.id === "join";
  const roomAddressParam = useMemo(
    () => (
      isJoinCommand
        ? (slashCommandDraft?.parameters.find((candidate) => candidate.definition.id === "roomAddress") ?? null)
        : null
    ),
    [isJoinCommand, slashCommandDraft],
  );
  const rawAddress = roomAddressParam?.value ?? "";
  const unexpectedText = isJoinCommand ? (slashCommandDraft?.unexpectedText ?? null) : null;
  const classification = useMemo(
    () => (isJoinCommand ? classifyRoomAddress(rawAddress) : null),
    [isJoinCommand, rawAddress],
  );
  const ownHomeserver = useMemo(
    () => homeserverFromClientId(clientId),
    [clientId],
  );
  const validAddress = isJoinCommand && !unexpectedText && classification?.status === "valid"
    ? classification.raw
    : null;
  const validServerName = classification?.status === "valid" ? classification.serverName : null;
  const joinPreviewKey = useMemo(
    () => (validAddress ? getJoinPreviewKey(clientId, validAddress) : null),
    [clientId, validAddress],
  );

  const requestIdRef = useRef(0);
  const immediatePreviewKeyRef = useRef<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);
  const [dismissedStripKey, setDismissedStripKey] = useState<string | null>(null);
  const [slowLoadingKey, setSlowLoadingKey] = useState<string | null>(null);
  const [previewState, setPreviewState] = useState<JoinCommandPreviewState>({
    status: "idle",
    key: null,
  });

  useEffect(() => {
    setDismissedStripKey(null);
  }, [joinPreviewKey]);

  useEffect(() => {
    if (!validAddress || !joinPreviewKey || classification?.status !== "valid") {
      requestIdRef.current += 1;
      setPreviewState({ status: "idle", key: null });
      setSlowLoadingKey(null);
      return;
    }

    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setSlowLoadingKey(null);

    const localPreview = findLocalRoomAccessPreview(
      clientId,
      validAddress,
      classification,
      useRoomStore.getState().rooms,
      useSpaceStore.getState().spaces,
    );

    if (localPreview) {
      setPreviewState({
        status: "valid",
        key: joinPreviewKey,
        clientId,
        roomAddress: validAddress,
        preview: localPreview,
        source: "local",
      });
    } else {
      setPreviewState((current) => (
        current.key === joinPreviewKey && current.status === "valid"
          ? current
          : {
            status: "loading",
            key: joinPreviewKey,
            clientId,
            roomAddress: validAddress,
            serverName: validServerName,
          }
      ));
    }

    const isImmediate = immediatePreviewKeyRef.current === joinPreviewKey;
    if (isImmediate) immediatePreviewKeyRef.current = null;
    const delayMs = isImmediate ? 0 : JOIN_PREVIEW_DEBOUNCE_MS;

    const slowTimer = localPreview
      ? null
      : setTimeout(() => {
        if (requestIdRef.current !== requestId) return;
        setSlowLoadingKey(joinPreviewKey);
      }, JOIN_PREVIEW_SLOW_MS);

    const debounceTimer = setTimeout(() => {
      previewRoomByAddress(validAddress, clientId)
        .then((preview) => {
          if (requestIdRef.current !== requestId) return;
          setSlowLoadingKey(null);
          setPreviewState({
            status: "valid",
            key: joinPreviewKey,
            clientId,
            roomAddress: validAddress,
            preview,
            source: "remote",
          });
        })
        .catch((error: unknown) => {
          if (requestIdRef.current !== requestId) return;
          setSlowLoadingKey(null);
          if (
            localPreview
            && (
              localPreview.membership === "Joined"
              || localPreview.membership === "Invited"
              || localPreview.membership === "Knocked"
              || localPreview.membership === "Banned"
            )
          ) {
            return;
          }
          setPreviewState({
            status: "invalid",
            key: joinPreviewKey,
            clientId,
            roomAddress: validAddress,
            error: classifyRoomJoinError(error, validServerName, "preview"),
          });
        });
    }, delayMs);

    return () => {
      clearTimeout(debounceTimer);
      if (slowTimer !== null) clearTimeout(slowTimer);
      if (requestIdRef.current === requestId) {
        requestIdRef.current += 1;
      }
    };
  }, [
    classification,
    clientId,
    joinPreviewKey,
    previewRoomByAddress,
    retryToken,
    roomId,
    validAddress,
    validServerName,
  ]);

  const activePreviewState = joinPreviewKey && previewState.key === joinPreviewKey
    ? previewState
    : null;
  const resolvedKind: JoinPreviewKind | null = activePreviewState?.status === "valid"
    ? classifyJoinPreview(activePreviewState.preview)
    : null;
  const isAlreadyHere = Boolean(
    activePreviewState?.status === "valid"
    && resolvedKind === "already-joined"
    && activePreviewState.preview.room_id === roomId,
  );
  const isSlowLoading = Boolean(
    activePreviewState?.status === "loading" && slowLoadingKey === joinPreviewKey,
  );
  const isStripDismissed = Boolean(joinPreviewKey && dismissedStripKey === joinPreviewKey);

  const stripState = useMemo<ComposerJoinPreviewStripState | null>(() => {
    if (!isJoinCommand || !activePreviewState || isStripDismissed) return null;
    if (activePreviewState.status === "valid") {
      return {
        status: "valid",
        address: activePreviewState.roomAddress,
        preview: activePreviewState.preview,
      };
    }
    if (activePreviewState.status === "invalid") {
      return {
        status: "error",
        address: activePreviewState.roomAddress,
        error: activePreviewState.error,
      };
    }
    return null;
  }, [activePreviewState, isJoinCommand, isStripDismissed]);

  const canSubmit = useMemo(() => {
    if (!isJoinCommand || !validAddress || unexpectedText) return false;
    if (!activePreviewState || activePreviewState.status === "loading") return true;
    if (activePreviewState.status === "invalid") {
      return !activePreviewState.error.blocksJoin;
    }
    if (activePreviewState.status === "valid") {
      if (isAlreadyHere) return false;
      if (
        resolvedKind === "knock-pending"
        || resolvedKind === "banned"
        || resolvedKind === "blocked-invite"
        || resolvedKind === "blocked-restricted"
      ) {
        return false;
      }
      return true;
    }
    return false;
  }, [activePreviewState, isAlreadyHere, isJoinCommand, resolvedKind, unexpectedText, validAddress]);

  const primaryAction = useMemo<ComposerPrimaryAction | null>(() => {
    if (!isJoinCommand) return null;

    if (resolvedKind === "already-joined") {
      if (isAlreadyHere) {
        return {
          label: t("timeline.composer.join.actions.here", { defaultValue: "Here" }),
          tone: "muted",
          disabled: true,
        };
      }
      return {
        label: t("timeline.composer.join.actions.open", { defaultValue: "Open" }),
        tone: "primary",
        disabled: !canSubmit,
      };
    }

    if (resolvedKind === "invited") {
      return {
        label: t("timeline.composer.join.actions.accept", { defaultValue: "Accept" }),
        tone: "primary",
        disabled: !canSubmit,
      };
    }

    if (resolvedKind === "knockable") {
      return {
        label: t("timeline.composer.join.actions.request", { defaultValue: "Request" }),
        tone: "warning",
        disabled: !canSubmit,
      };
    }

    if (resolvedKind === "knock-pending") {
      return {
        label: t("timeline.composer.join.actions.pending", { defaultValue: "Pending" }),
        tone: "muted",
        disabled: true,
      };
    }

    return {
      label: t("timeline.composer.join.actions.join", { defaultValue: "Join" }),
      tone: "primary",
      disabled: !canSubmit,
    };
  }, [canSubmit, isAlreadyHere, isJoinCommand, resolvedKind, t]);

  const parameterMetadata = useMemo<SlashCommandParameterRenderMetadataMap | undefined>(() => {
    if (!isJoinCommand) return undefined;

    if (unexpectedText) {
      return new Map([[
        "roomAddress",
        {
          tone: "destructive",
          hint: t("timeline.composer.slash.validation.unexpectedText", {
            text: unexpectedText,
            defaultValue: "Unexpected text: {{text}}",
          }),
          hintTone: "destructive",
        },
      ]]);
    }

    if (!classification || classification.status === "empty") {
      return new Map([[
        "roomAddress",
        {
          tone: "neutral",
          hint: t("timeline.composer.join.hints.idle", {
            defaultValue: "Alias, room ID, or Matrix link",
          }),
          hintTone: "muted",
        },
      ]]);
    }

    if (classification.status === "incomplete") {
      let hint: string;
      if (classification.canCompleteHomeserver && ownHomeserver) {
        hint = t("timeline.composer.join.hints.tabCompleteHomeserver", {
          server: ownHomeserver,
          defaultValue: "Tab for :{{server}}",
        });
      } else if (classification.hintKind === "incomplete-uri") {
        hint = t("timeline.composer.join.hints.incompleteUri", {
          defaultValue: "Finish the Matrix link",
        });
      } else {
        hint = t("timeline.composer.join.hints.addServerDomain", {
          defaultValue: "Add :server domain",
        });
      }
      return new Map([[
        "roomAddress",
        {
          tone: "neutral",
          hint,
          hintTone: "muted",
        },
      ]]);
    }

    if (classification.status === "invalid") {
      const hint = classification.reason === "user-id"
        ? t("timeline.composer.slash.validation.userIdNotRoomAddress", {
          defaultValue: "That's a user ID — enter #room:server, !id:server, or a Matrix link.",
        })
        : t("timeline.composer.slash.validation.invalidRoomAddress", {
          defaultValue: "Enter #room:server, !id:server, or a Matrix link.",
        });
      return new Map([[
        "roomAddress",
        {
          tone: "destructive",
          hint,
          hintTone: "destructive",
        },
      ]]);
    }

    if (activePreviewState?.status === "loading") {
      let loadingHint: string;
      if (isSlowLoading) {
        loadingHint = activePreviewState.serverName
          ? t("timeline.composer.join.hints.stillCheckingServer", {
            server: activePreviewState.serverName,
            defaultValue: "Still checking {{server}}… · Enter to join",
          })
          : t("timeline.composer.join.hints.stillChecking", {
            defaultValue: "Still checking… · Enter to join",
          });
      } else {
        loadingHint = activePreviewState.serverName
          ? t("timeline.composer.join.hints.checkingServer", {
            server: activePreviewState.serverName,
            defaultValue: "Checking {{server}}…",
          })
          : t("timeline.composer.join.hints.checking", {
            defaultValue: "Checking room…",
          });
      }
      return new Map([[
        "roomAddress",
        {
          state: "loading",
          tone: "loading",
          showLoadingSpinner: true,
          hint: loadingHint,
          hintTone: "muted",
        },
      ]]);
    }

    if (activePreviewState?.status === "valid" && resolvedKind) {
      return new Map([[
        "roomAddress",
        {
          state: "valid",
          tone: getPreviewChipTone(resolvedKind),
          hint: isStripDismissed
            ? resolveJoinTargetDisplayName(
              activePreviewState.roomAddress,
              activePreviewState.preview,
              activePreviewState.preview.room_id,
            )
            : null,
          hintTone: "muted",
        },
      ]]);
    }

    if (activePreviewState?.status === "invalid") {
      return new Map([[
        "roomAddress",
        {
          state: "invalid",
          tone: activePreviewState.error.tone === "destructive" ? "destructive" : "warning",
          hint: isStripDismissed ? activePreviewState.error.message : null,
          hintTone: activePreviewState.error.tone === "destructive" ? "destructive" : "muted",
        },
      ]]);
    }

    return undefined;
  }, [
    activePreviewState,
    classification,
    isJoinCommand,
    isSlowLoading,
    isStripDismissed,
    ownHomeserver,
    resolvedKind,
    t,
    unexpectedText,
  ]);

  const dismissStrip = useCallback(() => {
    if (!stripState || !joinPreviewKey) return false;
    setDismissedStripKey(joinPreviewKey);
    return true;
  }, [joinPreviewKey, stripState]);

  const retryPreview = useCallback(() => {
    if (!joinPreviewKey) return;
    immediatePreviewKeyRef.current = joinPreviewKey;
    setDismissedStripKey(null);
    setRetryToken((value) => value + 1);
  }, [joinPreviewKey]);

  const tryCompleteHomeserverWithTab = useCallback(() => {
    if (
      !isJoinCommand
      || unexpectedText
      || !ownHomeserver
      || classification?.status !== "incomplete"
      || !classification.canCompleteHomeserver
      || !roomAddressParam
    ) {
      return false;
    }

    const completedAddress = `${rawAddress.trim()}:${ownHomeserver}`;
    const edit = defaultSlashCommandController.updateParameter(
      text,
      "roomAddress",
      completedAddress,
      completedAddress.length,
    );
    if (!edit) return false;

    immediatePreviewKeyRef.current = getJoinPreviewKey(clientId, completedAddress);
    setDismissedStripKey(null);
    onValueChange(edit.value, edit.cursorPosition);
    return true;
  }, [
    classification,
    clientId,
    isJoinCommand,
    onValueChange,
    ownHomeserver,
    rawAddress,
    roomAddressParam,
    text,
    unexpectedText,
  ]);

  const handleShiftSubmit = useCallback(() => {
    if (!isJoinCommand || !validAddress) return false;
    if (resolvedKind === "knockable" || resolvedKind === "knock-pending") {
      onOpenJoinDialog(validAddress);
      return true;
    }
    return false;
  }, [isJoinCommand, onOpenJoinDialog, resolvedKind, validAddress]);

  const submitJoin = useCallback((options?: { forceJoin?: boolean }): boolean => {
    if (!isJoinCommand || !validAddress || unexpectedText) return false;
    const forceJoin = options?.forceJoin === true;
    if (!forceJoin && !canSubmit) return false;

    const cachedPreview = activePreviewState?.status === "valid"
      ? activePreviewState.preview
      : null;

    if (!forceJoin && cachedPreview && resolvedKind === "already-joined") {
      if (isAlreadyHere) return false;
      focusLocalRoomOrSpace(clientId, cachedPreview);
      return true;
    }

    if (!forceJoin && cachedPreview && resolvedKind === "invited") {
      useJoinOperationStore.getState().startAcceptInvite({
        clientId,
        address: validAddress,
        preview: cachedPreview,
      });
      return true;
    }

    if (!forceJoin && cachedPreview && resolvedKind === "knockable") {
      useJoinOperationStore.getState().startKnock({
        clientId,
        address: validAddress,
        preview: cachedPreview,
      });
      return true;
    }

    useJoinOperationStore.getState().startJoin({
      clientId,
      address: validAddress,
      preview: cachedPreview,
    });
    return true;
  }, [
    activePreviewState,
    canSubmit,
    clientId,
    isAlreadyHere,
    isJoinCommand,
    resolvedKind,
    unexpectedText,
    validAddress,
  ]);

  return {
    isJoinCommand,
    canSubmit,
    primaryAction,
    parameterMetadata,
    stripState,
    dismissStrip,
    retryPreview,
    tryCompleteHomeserverWithTab,
    handleShiftSubmit,
    submitJoin,
  };
}
