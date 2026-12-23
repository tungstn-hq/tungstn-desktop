import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { StatusPanel } from "@/components/ui/status-panel";
import { CoreCommandError } from "@/core/bridge/common";
import {
  cancelKnockRequest,
  createRoomEntry,
  getRoom,
  joinRoomByAddress,
  knockRoomByAddress,
  previewRoomByAddress,
} from "@/core/bridge/rooms";
import { addSpaceChild } from "@/core/bridge/spaces";
import type { CreateRoomRequest, RoomAccessPreview, RoomType, RoomVisibility } from "@/core/types";
import { RoomType as RoomTypeValue } from "@/core/types";
import {
  classifyRoomAddress,
  classifyRoomJoinError,
  extractRoomAddressServerName,
} from "@/lib/room-join";
import { useClientStore } from "@/stores/client-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import {
  AddRoomDialogFooter,
  AddRoomDialogToolbar,
  CreateRoomView,
  ExistingRoomView,
  JoinByAddressView,
  type CreateFieldErrorMessages,
  type CreateRoomViewHandle,
} from "./add-room-dialog-sections";
import {
  type CreateFormValidationErrors,
  type DialogView,
  filterExistingEntries,
  getExistingEntries,
  getJoinAccessMode,
  getVisibleVisibilityOptions,
  normalizeCreateEnableE2ee,
  normalizeCreateRoomAliasName,
  resolveCreateRoomAliasName,
  resolveRoomAliasServerName,
  slugifyRoomAlias,
  validateCreateForm,
} from "./add-room-dialog.model";
import type { SelectViewOptions } from "./add-room-dialog/toolbar";

const AUTO_PREVIEW_DEBOUNCE_MS = 450;

interface AddRoomDialogProps {
  open: boolean;
  onClose: () => void;
  spaceId?: string | null;
  initialView?: DialogView;
  initialAddress?: string;
}

export function AddRoomDialog({
  open,
  onClose,
  spaceId,
  initialView,
  initialAddress,
}: AddRoomDialogProps) {
  const { t } = useTranslation();
  const rooms = useRoomStore((s) => s.rooms);
  const spaces = useSpaceStore((s) => s.spaces);
  const roomFilters = useSpaceStore((s) => s.roomFilters);
  const setActiveRoom = useRoomStore((s) => s.setActiveRoom);
  const setActiveSpace = useSpaceStore((s) => s.setActiveSpace);
  const setActiveOtherRooms = useSpaceStore((s) => s.setActiveOtherRooms);
  const fetchRooms = useRoomStore((s) => s.fetchRooms);
  const upsertRoom = useRoomStore((s) => s.upsertRoom);
  const fetchSpaces = useSpaceStore((s) => s.fetchSpaces);
  const activeClientId = useClientStore((s) => s.activeClientId);

  const activeSpace = useMemo(
    () => spaces.find((entry) => entry.space_id === spaceId) ?? null,
    [spaceId, spaces],
  );
  const activeSpaceId = activeSpace?.space_id ?? null;
  const createClientId = activeSpace?.client_id ?? activeClientId ?? rooms[0]?.client_id ?? spaces[0]?.client_id ?? null;
  const roomAliasServerName = useMemo(
    () => resolveRoomAliasServerName(activeSpaceId, createClientId),
    [activeSpaceId, createClientId],
  );

  const [activeView, setActiveView] = useState<DialogView>("create");
  const [autoFocusPanel, setAutoFocusPanel] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isPreviewing, setIsPreviewing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [topic, setTopic] = useState("");
  const [roomAliasName, setRoomAliasName] = useState("");
  const [aliasEditedManually, setAliasEditedManually] = useState(false);
  const [createFieldErrors, setCreateFieldErrors] = useState<CreateFormValidationErrors>({});
  const [roomType, setRoomType] = useState<RoomType>(RoomTypeValue.Default);
  const [visibility, setVisibility] = useState<RoomVisibility>(activeSpace ? "Restricted" : "Private");
  const [enableE2ee, setEnableE2ee] = useState(true);
  const [address, setAddress] = useState("");
  const [accessPreview, setAccessPreview] = useState<RoomAccessPreview | null>(null);
  const [knockReason, setKnockReason] = useState("");
  const [existingQuery, setExistingQuery] = useState("");
  const [selectedExistingId, setSelectedExistingId] = useState<string | null>(null);
  const [scrollAffordance, setScrollAffordance] = useState({
    canScrollUp: false,
    canScrollDown: false,
  });
  const [scrollContainer, setScrollContainer] = useState<HTMLDivElement | null>(null);
  const [scrollContent, setScrollContent] = useState<HTMLDivElement | null>(null);

  const deferredExistingQuery = useDeferredValue(existingQuery);
  const dialogSessionRef = useRef(0);
  const previewRequestRef = useRef(0);
  const attemptedPreviewAddressRef = useRef<string | null>(null);
  const immediatePreviewAddressRef = useRef<string | null>(null);
  const createViewRef = useRef<CreateRoomViewHandle | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const handleScrollContainerRef = useCallback((node: HTMLDivElement | null) => {
    scrollContainerRef.current = node;
    setScrollContainer(node);
  }, []);

  const activeSpaceIdRef = useRef(activeSpaceId);
  activeSpaceIdRef.current = activeSpaceId;

  const updateScrollAffordance = useCallback(() => {
    const el = scrollContainerRef.current;
    if (!el) {
      setScrollAffordance((prev) => {
        if (!prev.canScrollUp && !prev.canScrollDown) return prev;
        return { canScrollUp: false, canScrollDown: false };
      });
      return;
    }
    const nextCanScrollUp = el.scrollTop > 1;
    const nextCanScrollDown = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
    setScrollAffordance((prev) => {
      if (prev.canScrollUp === nextCanScrollUp && prev.canScrollDown === nextCanScrollDown) {
        return prev;
      }
      return { canScrollUp: nextCanScrollUp, canScrollDown: nextCanScrollDown };
    });
  }, []);

  useEffect(() => {
    dialogSessionRef.current += 1;
    previewRequestRef.current += 1;
    attemptedPreviewAddressRef.current = null;
    if (!open) {
      immediatePreviewAddressRef.current = null;
      setScrollAffordance({ canScrollUp: false, canScrollDown: false });
      return;
    }
    const startView: DialogView = initialView ?? "create";
    const startAddress = startView === "join" ? (initialAddress?.trim() ?? "") : "";
    immediatePreviewAddressRef.current = startAddress || null;
    setActiveView(startView);
    setAutoFocusPanel(true);
    setIsSubmitting(false);
    setIsPreviewing(false);
    setError(null);
    setName("");
    setTopic("");
    setRoomAliasName("");
    setAliasEditedManually(false);
    setCreateFieldErrors({});
    setRoomType(RoomTypeValue.Default);
    setVisibility(activeSpaceIdRef.current ? "Restricted" : "Private");
    setEnableE2ee(true);
    setAddress(startAddress);
    setAccessPreview(null);
    setKnockReason("");
    setExistingQuery("");
    setSelectedExistingId(null);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }

    return () => {
      dialogSessionRef.current += 1;
    };
  }, [initialAddress, initialView, open, spaceId]);

  useEffect(() => {
    if (!open || activeView !== "join" || accessPreview !== null || isSubmitting) return;
    const trimmed = address.trim();
    if (classifyRoomAddress(trimmed).status !== "valid") return;
    if (attemptedPreviewAddressRef.current === trimmed) return;

    const clientId = activeSpace?.client_id ?? activeClientId;
    const sessionId = dialogSessionRef.current;
    const isImmediate = immediatePreviewAddressRef.current === trimmed;
    if (isImmediate) immediatePreviewAddressRef.current = null;
    const delayMs = isImmediate ? 0 : AUTO_PREVIEW_DEBOUNCE_MS;
    const timer = window.setTimeout(() => {
      const requestId = ++previewRequestRef.current;
      attemptedPreviewAddressRef.current = trimmed;
      setIsPreviewing(true);
      void previewRoomByAddress(trimmed, clientId ?? null)
        .then((nextPreview) => {
          if (dialogSessionRef.current !== sessionId || previewRequestRef.current !== requestId) return;
          setAccessPreview(nextPreview);
          setError(null);
        })
        .catch(() => {
          // Ignore passive lookup failures while typing; explicit submit surfaces errors.
        })
        .finally(() => {
          if (dialogSessionRef.current === sessionId && previewRequestRef.current === requestId) {
            setIsPreviewing(false);
          }
        });
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
      previewRequestRef.current += 1;
      setIsPreviewing(false);
    };
  }, [accessPreview, activeClientId, activeSpace?.client_id, activeView, address, isSubmitting, open]);

  const existingEntries = useMemo(
    () => getExistingEntries(activeSpace, rooms, spaces, roomFilters),
    [activeSpace, roomFilters, rooms, spaces],
  );
  const filteredExistingEntries = useMemo(
    () => filterExistingEntries(existingEntries, deferredExistingQuery),
    [deferredExistingQuery, existingEntries],
  );
  const effectiveSelectedExistingId = useMemo(
    () => (
      filteredExistingEntries.some((entry) => entry.id === selectedExistingId)
        ? selectedExistingId
        : null
    ),
    [filteredExistingEntries, selectedExistingId],
  );
  const visibleVisibilityOptions = useMemo(
    () => getVisibleVisibilityOptions(roomType, activeSpace),
    [activeSpace, roomType],
  );
  const resolvedVisibility = useMemo<RoomVisibility>(() => {
    const matchesVisible = visibleVisibilityOptions.some((option) => option.value === visibility);
    if (matchesVisible) return visibility;
    return visibleVisibilityOptions[0]?.value ?? "Private";
  }, [visibility, visibleVisibilityOptions]);
  const effectiveRoomAliasName = useMemo(
    () => resolveCreateRoomAliasName(name, roomAliasName, aliasEditedManually),
    [aliasEditedManually, name, roomAliasName],
  );
  const isSpaceCreate = roomType === RoomTypeValue.Space;
  const createFieldErrorMessages = useMemo<CreateFieldErrorMessages>(() => {
    const messages: CreateFieldErrorMessages = {};
    if (createFieldErrors.name === "emptyName") {
      messages.name = isSpaceCreate
        ? t("roomList.addRoom.errors.emptySpaceName", { defaultValue: "Enter a space name." })
        : t("roomList.addRoom.errors.emptyName", { defaultValue: "Enter a room name." });
    }
    if (createFieldErrors.alias === "emptyAddress") {
      messages.alias = isSpaceCreate
        ? t("roomList.addRoom.errors.emptySpaceAddress", {
          defaultValue: "Enter a public address for this space.",
        })
        : t("roomList.addRoom.errors.emptyAddress", {
          defaultValue: "Enter a public address for this room.",
        });
    }
    return messages;
  }, [createFieldErrors.alias, createFieldErrors.name, isSpaceCreate, t]);
  const joinAccessMode = useMemo(() => getJoinAccessMode(accessPreview), [accessPreview]);

  useEffect(() => {
    if (!open) return;
    updateScrollAffordance();
    if (typeof ResizeObserver === "undefined") return;
    if (!scrollContainer && !scrollContent) return;

    const observer = new ResizeObserver(() => {
      updateScrollAffordance();
    });
    if (scrollContainer) observer.observe(scrollContainer);
    if (scrollContent) observer.observe(scrollContent);

    return () => {
      observer.disconnect();
    };
  }, [open, scrollContainer, scrollContent, updateScrollAffordance]);

  useEffect(() => {
    if (!open) return;
    updateScrollAffordance();
    const frameId = window.requestAnimationFrame(updateScrollAffordance);
    return () => {
      window.cancelAnimationFrame(frameId);
    };
  }, [
    open,
    scrollContainer,
    activeView,
    roomType,
    resolvedVisibility,
    createFieldErrors,
    accessPreview,
    joinAccessMode,
    filteredExistingEntries.length,
    error,
    updateScrollAffordance,
  ]);

  const handleRoomTypeChange = (nextType: RoomType) => {
    setRoomType(nextType);
    if (nextType === RoomTypeValue.Space && visibility === "Restricted") {
      setVisibility("Private");
    }
  };

  const handleVisibilityChange = (nextVisibility: RoomVisibility) => {
    setVisibility(nextVisibility);
    if (nextVisibility !== "Public") {
      setError(null);
      setCreateFieldErrors((prev) => {
        if (!prev.alias) return prev;
        const next: CreateFormValidationErrors = { ...prev };
        delete next.alias;
        return next;
      });
    }
  };

  const handleNameChange = (nextName: string) => {
    setName(nextName);
    setCreateFieldErrors((prev) => {
      const clearAlias = !aliasEditedManually && Boolean(slugifyRoomAlias(nextName).trim());
      if (!prev.name && (!clearAlias || !prev.alias)) return prev;
      const next: CreateFormValidationErrors = { ...prev };
      delete next.name;
      if (clearAlias) {
        delete next.alias;
      }
      return next;
    });
  };

  const handleRoomAliasNameChange = (nextAlias: string) => {
    setAliasEditedManually(true);
    setRoomAliasName(nextAlias);
    setCreateFieldErrors((prev) => {
      if (!prev.alias) return prev;
      const next: CreateFormValidationErrors = { ...prev };
      delete next.alias;
      return next;
    });
  };

  const switchToView = (nextView: DialogView, options?: SelectViewOptions) => {
    if (isSubmitting) return;
    setAutoFocusPanel(!options?.preserveTabFocus);
    setActiveView(nextView);
    setError(null);
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
  };

  const handleAddressChange = (nextAddress: string) => {
    previewRequestRef.current += 1;
    attemptedPreviewAddressRef.current = null;
    setAddress(nextAddress);
    setAccessPreview(null);
    setIsPreviewing(false);
    setError(null);
  };

  const handleCreate = async () => {
    if (isSubmitting) return;
    const requestVisibility = resolvedVisibility;
    const validationErrors = validateCreateForm(name, requestVisibility, effectiveRoomAliasName);
    if (validationErrors.name || validationErrors.alias) {
      setError(null);
      setCreateFieldErrors(validationErrors);
      createViewRef.current?.focusField(validationErrors.name ? "name" : "alias");
      return;
    }

    const clientId = createClientId;
    if (!clientId) {
      setCreateFieldErrors({});
      setError(t("roomList.addRoom.errors.noActiveClient", { defaultValue: "No active client is available." }));
      return;
    }

    const trimmedName = name.trim();
    const roomAliasNameForRequest = normalizeCreateRoomAliasName(
      requestVisibility,
      effectiveRoomAliasName,
    );

    const request: CreateRoomRequest = {
      name: trimmedName,
      topic: topic.trim() || null,
      room_type: roomType,
      visibility: requestVisibility,
      enable_e2ee: normalizeCreateEnableE2ee(roomType, requestVisibility, enableE2ee),
      room_alias_name: roomAliasNameForRequest,
      parent_space_id: activeSpace?.space_id ?? null,
    };

    const sessionId = dialogSessionRef.current;
    setIsSubmitting(true);
    setError(null);
    setCreateFieldErrors({});
    try {
      const entryId = await createRoomEntry(clientId, request);
      await Promise.all([fetchRooms(clientId), fetchSpaces(clientId)]);
      if (dialogSessionRef.current !== sessionId) return;
      if (useSpaceStore.getState().spaces.some((space) => space.space_id === entryId)) {
        setActiveSpace(entryId);
        setActiveRoom(null);
      } else if (!activeSpace) {
        setActiveOtherRooms();
        setActiveRoom(entryId);
      } else {
        setActiveSpace(activeSpace.space_id);
        setActiveRoom(entryId);
      }
      onClose();
    } catch (e) {
      if (dialogSessionRef.current !== sessionId) return;
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      if (
        requestVisibility === "Public"
        && /M_ROOM_IN_USE|alias|room address|already taken/i.test(message)
      ) {
        window.requestAnimationFrame(() => {
          if (dialogSessionRef.current === sessionId) {
            createViewRef.current?.focusField("alias");
          }
        });
      }
    } finally {
      if (dialogSessionRef.current === sessionId) {
        setIsSubmitting(false);
      }
    }
  };

  const handleJoin = async () => {
    if (isSubmitting) return;
    const trimmed = address.trim();
    if (!trimmed) return;

    const sessionId = dialogSessionRef.current;
    previewRequestRef.current += 1;
    attemptedPreviewAddressRef.current = trimmed;
    setIsPreviewing(false);
    setIsSubmitting(true);
    setError(null);
    try {
      const clientId = activeSpace?.client_id ?? activeClientId;
      if (!accessPreview) {
        const nextPreview = await previewRoomByAddress(trimmed, clientId ?? null);
        if (dialogSessionRef.current !== sessionId) return;
        setAccessPreview(nextPreview);
        return;
      }

      if (joinAccessMode === "blocked") return;

      if (joinAccessMode === "pending") {
        await cancelKnockRequest(accessPreview.client_id, accessPreview.room_id);
        await Promise.all([fetchRooms(accessPreview.client_id), fetchSpaces(accessPreview.client_id)]);
        const refreshed = await previewRoomByAddress(trimmed, accessPreview.client_id);
        if (dialogSessionRef.current !== sessionId) return;
        setAccessPreview(refreshed);
        return;
      }

      if (joinAccessMode === "knock") {
        await knockRoomByAddress(trimmed, accessPreview.client_id, knockReason.trim() || null);
        await Promise.all([fetchRooms(accessPreview.client_id), fetchSpaces(accessPreview.client_id)]);
        const refreshed = await previewRoomByAddress(trimmed, accessPreview.client_id);
        if (dialogSessionRef.current !== sessionId) return;
        setKnockReason("");
        setAccessPreview(refreshed);
        return;
      }

      const joinedId = accessPreview.membership === "Joined"
        ? accessPreview.room_id
        : await joinRoomByAddress(trimmed, accessPreview.client_id);
      if (activeSpace) {
        await addSpaceChild(activeSpace.client_id, activeSpace.space_id, joinedId);
      }
      await Promise.all([fetchRooms(accessPreview.client_id), fetchSpaces(accessPreview.client_id)]);
      if (accessPreview.room_type !== RoomTypeValue.Space) {
        const joinedRoom = await getRoom(accessPreview.client_id, joinedId).catch(() => null);
        if (joinedRoom) {
          upsertRoom(joinedRoom);
        }
      }
      if (dialogSessionRef.current !== sessionId) return;
      if (useSpaceStore.getState().spaces.some((space) => space.space_id === joinedId)) {
        setActiveSpace(joinedId);
        setActiveRoom(null);
      } else if (!activeSpace && !accessPreview.is_direct) {
        setActiveOtherRooms();
        setActiveRoom(joinedId);
      } else {
        setActiveSpace(activeSpace?.space_id ?? null);
        setActiveRoom(joinedId);
      }
      onClose();
    } catch (e) {
      if (dialogSessionRef.current !== sessionId) return;
      if (e instanceof CoreCommandError) {
        const descriptor = classifyRoomJoinError(
          e,
          extractRoomAddressServerName(trimmed),
          accessPreview ? "join" : "preview",
        );
        setError(descriptor.message);
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (dialogSessionRef.current === sessionId) {
        setIsSubmitting(false);
      }
    }
  };

  const handleAddExisting = async () => {
    if (isSubmitting || !activeSpace || !effectiveSelectedExistingId) return;

    const sessionId = dialogSessionRef.current;
    setIsSubmitting(true);
    setError(null);
    try {
      await addSpaceChild(activeSpace.client_id, activeSpace.space_id, effectiveSelectedExistingId);
      await fetchSpaces(activeSpace.client_id);
      if (dialogSessionRef.current !== sessionId) return;
      setActiveSpace(activeSpace.space_id);
      onClose();
    } catch (e) {
      if (dialogSessionRef.current !== sessionId) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (dialogSessionRef.current === sessionId) {
        setIsSubmitting(false);
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={(nextOpen: boolean) => { if (!nextOpen) onClose(); }}>
      <DialogContent
        onEscapeKeyDown={(event) => {
          const targetRole = event.target instanceof HTMLElement
            ? event.target.getAttribute("role")
            : null;
          const activeRole = document.activeElement?.getAttribute("role") ?? null;
          if (
            activeView === "existing"
            && existingQuery.length > 0
            && (targetRole === "searchbox" || activeRole === "searchbox")
          ) {
            event.preventDefault();
            setExistingQuery("");
          }
        }}
        className="flex max-h-[min(52rem,calc(100dvh-2rem))] w-[calc(100vw-2rem)] max-w-xl flex-col overflow-hidden select-none p-0"
      >
        <div className="border-b border-border/70 px-6 pb-3.5 pt-5">
          <DialogHeader className="mb-0 pr-8">
            <DialogTitle className="truncate text-xl font-semibold">
              {activeSpace
                ? t("roomList.addRoom.dialog.addToSpaceTitle", {
                  spaceName: activeSpace.display_name,
                  defaultValue: "Add to {{spaceName}}",
                })
                : t("roomList.addRoom.dialog.title", { defaultValue: "Join or Create" })}
            </DialogTitle>
            <DialogDescription>
              {activeSpace
                ? t("roomList.addRoom.dialog.addToSpaceDescription", {
                  defaultValue: "Create a new room, link an existing room, or join one directly into this space.",
                })
                : t("roomList.addRoom.dialog.description", {
                  defaultValue: "Join an existing room or create a new one.",
                })}
            </DialogDescription>
          </DialogHeader>

          <AddRoomDialogToolbar
            activeView={activeView}
            activeSpace={activeSpace}
            disabled={isSubmitting}
            onSelectView={switchToView}
          />
        </div>

        <div className="relative flex min-h-0 flex-1 flex-col">
          <div
            ref={handleScrollContainerRef}
            role="tabpanel"
            id={`add-room-panel-${activeView}`}
            aria-labelledby={`add-room-tab-${activeView}`}
            onScroll={updateScrollAffordance}
            className="min-h-0 flex-1 overflow-y-auto px-6 py-4"
          >
            <div ref={setScrollContent}>
              {activeView === "create" && (
                <CreateRoomView
                  ref={createViewRef}
                  roomType={roomType}
                  visibility={resolvedVisibility}
                  enableE2ee={enableE2ee}
                  name={name}
                  topic={topic}
                  roomAliasName={effectiveRoomAliasName}
                  roomAliasServerName={roomAliasServerName}
                  visibleVisibilityOptions={visibleVisibilityOptions}
                  fieldErrors={createFieldErrorMessages}
                  isSubmitting={isSubmitting}
                  autoFocusInput={autoFocusPanel}
                  onRoomTypeChange={handleRoomTypeChange}
                  onVisibilityChange={handleVisibilityChange}
                  onEnableE2eeChange={setEnableE2ee}
                  onNameChange={handleNameChange}
                  onTopicChange={setTopic}
                  onRoomAliasNameChange={handleRoomAliasNameChange}
                  onSubmit={handleCreate}
                />
              )}

              {activeView === "join" && (
                <JoinByAddressView
                  address={address}
                  onAddressChange={handleAddressChange}
                  preview={accessPreview}
                  isPreviewing={isPreviewing}
                  isSubmitting={isSubmitting}
                  autoFocusInput={autoFocusPanel}
                  joinAccessMode={joinAccessMode}
                  knockReason={knockReason}
                  onKnockReasonChange={setKnockReason}
                  onSubmit={handleJoin}
                  isSpaceContext={activeSpace !== null}
                />
              )}

              {activeView === "existing" && activeSpace && (
                <ExistingRoomView
                  activeSpaceName={activeSpace.display_name}
                  clientId={activeSpace.client_id}
                  hasEntries={existingEntries.length > 0}
                  filteredEntries={filteredExistingEntries}
                  query={existingQuery}
                  onQueryChange={setExistingQuery}
                  selectedExistingId={effectiveSelectedExistingId}
                  autoFocusInput={autoFocusPanel}
                  isSubmitting={isSubmitting}
                  onSelect={setSelectedExistingId}
                />
              )}
            </div>
          </div>

          {scrollAffordance.canScrollUp && (
            <div
              aria-hidden="true"
              data-scroll-fade="top"
              className="pointer-events-none absolute inset-x-0 top-0 h-5 bg-gradient-to-b from-card to-transparent"
            />
          )}
          {scrollAffordance.canScrollDown && (
            <div
              aria-hidden="true"
              data-scroll-fade="bottom"
              className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t from-card to-transparent"
            />
          )}
        </div>

        {error && (
          <div className="px-6 pb-4 pt-1">
            <StatusPanel variant="error">
              {error}
            </StatusPanel>
          </div>
        )}

        <DialogFooter variant="separated" className="px-6 pb-5 pt-3.5">
          <AddRoomDialogFooter
            activeView={activeView}
            activeSpace={activeSpace}
            isSubmitting={isSubmitting}
            address={address}
            selectedExistingId={effectiveSelectedExistingId}
            joinAccessMode={joinAccessMode}
            onClose={onClose}
            onCreate={handleCreate}
            onJoin={handleJoin}
            onAddExisting={handleAddExisting}
          />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
