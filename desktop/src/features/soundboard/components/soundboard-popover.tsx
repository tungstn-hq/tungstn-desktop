import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { Loader2, Music2, Plus, Radio, Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { VList, type VListHandle } from "virtua";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { soundboardFavoriteCommandIds } from "@/core/commands/ids";
import { defaultSystemShortcutSettingsJson } from "@/core/shortcuts/system-shortcut-preferences";
import type { RoomSoundboardPolicy } from "@/core/types";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { soundboardAudioEngine, soundboardDecodedCacheKey } from "../audio/soundboard-audio-engine";
import {
  soundboardMasterVolumeToScalar,
  useSoundboardAudioPreferenceStore,
} from "../state/soundboard-audio-preferences";
import { soundboardRoomStateKey, useSoundboardStore } from "../state/soundboard-store";
import { SoundboardMiniRail } from "./soundboard-mini-rail";
import {
  buildSoundboardPickerModel,
  collectPickerPredecodeSounds,
  resolveFavoriteSlotShortcutMap,
  resolveScrollActiveSectionId,
  resolveUploadTargetInfo,
  soundboardFavoriteRefKey,
  type SoundboardPickerRow,
  type SoundboardPickerSoundEntry,
} from "./soundboard-picker-rows";
import { SoundboardPopoverFooter } from "./soundboard-popover-footer";
import { SoundboardRoomSubheading, SoundboardSectionHeading } from "./soundboard-section-heading";
import { SoundboardTile } from "./soundboard-tile";
import { SoundboardUploadDialog, type SoundboardUploadSubmitPayload } from "./soundboard-upload-dialog";

const PREDECODE_OPEN_LIMIT = 16;
const PROGRAMMATIC_SCROLL_LOCK_MS = 250;
const VLIST_ROW_SIZE_HINT = 48;
const VLIST_BUFFER_SIZE = 320;
const VLIST_SCROLL_INSTANT_PROPS = { "data-scroll-instant": "" } as Record<string, string>;

const DEFAULT_POLICY: RoomSoundboardPolicy = {
  enabled: true,
  allow_external_sounds: true,
  play_power_level: 0,
  version: 1,
};

export interface SoundboardPopoverProps {
  clientId: string;
  roomId: string;
  canPublishData?: boolean;
  soundboardPolicy?: RoomSoundboardPolicy | null;
  hasNonMsc4577Peers?: boolean;
  isDeafened?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  trigger: ReactElement;
}

export function SoundboardPopover({
  clientId,
  roomId,
  canPublishData = true,
  soundboardPolicy = null,
  hasNonMsc4577Peers = false,
  isDeafened = false,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  onCloseAutoFocus,
  side = "top",
  align = "center",
  sideOffset = 10,
  trigger,
}: SoundboardPopoverProps) {
  const { t } = useTranslation();
  const [internalOpen, setInternalOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedSectionIds, setCollapsedSectionIds] = useState<Set<string>>(() => new Set());
  const [activeSectionId, setActiveSectionId] = useState<string | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [triggeringKey, setTriggeringKey] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const listRef = useRef<VListHandle>(null);
  const programmaticScrollUntilRef = useRef(0);
  const pendingJumpSectionIdRef = useRef<string | null>(null);
  const wasSearchingRef = useRef(false);
  const failedPredecodeKeysRef = useRef<Set<string>>(new Set());
  const predecodeSessionRef = useRef(0);

  const isOpen = controlledOpen ?? internalOpen;
  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (controlledOpen === undefined) setInternalOpen(nextOpen);
      controlledOnOpenChange?.(nextOpen);
      if (!nextOpen) soundboardAudioEngine.stopPreview();
    },
    [controlledOnOpenChange, controlledOpen],
  );

  const roomKey = soundboardRoomStateKey(clientId, roomId);
  const accountState = useSoundboardStore((s) => s.accountStateByClient[clientId]);
  const roomState = useSoundboardStore((s) => s.roomStateByKey[roomKey]);
  const pickerCatalog = useSoundboardStore((s) => s.pickerCatalogByKey[roomKey]);
  const loadingRoom = useSoundboardStore((s) => s.loadingRoomByKey[roomKey] === true);
  const loadingAccount = useSoundboardStore((s) => s.loadingAccountByClient[clientId] === true);
  const loadingPickerCatalog = useSoundboardStore((s) => s.loadingPickerCatalogByKey[roomKey] === true);

  const loadAccountSoundboardState = useSoundboardStore((s) => s.loadAccountSoundboardState);
  const loadRoomSoundboardState = useSoundboardStore((s) => s.loadRoomSoundboardState);
  const loadPickerCatalog = useSoundboardStore((s) => s.loadPickerCatalog);
  const triggerSound = useSoundboardStore((s) => s.triggerSound);
  const stopAllLocal = useSoundboardStore((s) => s.stopAllLocal);
  const stopAllOwn = useSoundboardStore((s) => s.stopAllOwn);
  const setPreferences = useSoundboardStore((s) => s.setPreferences);
  const createPersonalPack = useSoundboardStore((s) => s.createPersonalPack);
  const addPersonalSound = useSoundboardStore((s) => s.addPersonalSound);
  const createRoomPack = useSoundboardStore((s) => s.createRoomPack);
  const addRoomSound = useSoundboardStore((s) => s.addRoomSound);

  const masterVolume = useSoundboardAudioPreferenceStore((s) => s.masterVolume);
  const isMuted = useSoundboardAudioPreferenceStore((s) => s.isMuted);
  const legacyCompatFallbackEnabled = useSoundboardAudioPreferenceStore((s) => s.legacyCompatFallbackEnabled);
  const setMasterVolume = useSoundboardAudioPreferenceStore((s) => s.setMasterVolume);
  const toggleMuted = useSoundboardAudioPreferenceStore((s) => s.toggleMuted);

  const systemShortcutsPreference = usePreference<string>(
    preferenceKeys.systemShortcuts,
    defaultSystemShortcutSettingsJson,
  );
  const favoriteSlotShortcutByNumber = useMemo(
    () => resolveFavoriteSlotShortcutMap(systemShortcutsPreference.value),
    [systemShortcutsPreference.value],
  );

  const compatFallbackActive = legacyCompatFallbackEnabled && hasNonMsc4577Peers;
  const effectivePolicy = soundboardPolicy ?? roomState?.policy ?? DEFAULT_POLICY;
  const canPublish = canPublishData !== false;

  useEffect(() => {
    setCollapsedSectionIds((prev) => (prev.size === 0 ? prev : new Set()));
    setActiveSectionId(null);
    pendingJumpSectionIdRef.current = null;
  }, [clientId, roomId]);

  useEffect(() => {
    if (!isOpen) {
      setActiveSectionId(null);
      pendingJumpSectionIdRef.current = null;
      programmaticScrollUntilRef.current = 0;
    }
  }, [isOpen]);

  useEffect(() => {
    predecodeSessionRef.current += 1;
    failedPredecodeKeysRef.current.clear();
  }, [clientId, isOpen]);

  useEffect(() => {
    if (!isOpen) soundboardAudioEngine.stopPreview();
  }, [isOpen]);

  useEffect(() => () => soundboardAudioEngine.stopPreview(), []);

  useEffect(() => {
    if (!isOpen || !clientId || !roomId) return;
    let active = true;
    setLoadError(null);
    const snapshot = useSoundboardStore.getState();
    const targetRoomKey = soundboardRoomStateKey(clientId, roomId);
    const recordError = (error: unknown) => {
      if (!active) return;
      const msg = error instanceof Error ? error.message : String(error);
      setLoadError((prev) => prev ?? msg);
    };
    if (!snapshot.roomStateByKey[targetRoomKey] && !snapshot.loadingRoomByKey[targetRoomKey]) {
      void loadRoomSoundboardState(clientId, roomId).catch(recordError);
    }
    if (!snapshot.accountStateByClient[clientId] && !snapshot.loadingAccountByClient[clientId]) {
      void loadAccountSoundboardState(clientId).catch(recordError);
    }
    void loadPickerCatalog(clientId, roomId, { force: true }).catch(recordError);
    return () => {
      active = false;
    };
  }, [clientId, isOpen, loadAccountSoundboardState, loadPickerCatalog, loadRoomSoundboardState, roomId]);

  const handleRetryLoad = useCallback(() => {
    if (!clientId || !roomId) return;
    setLoadError(null);
    const snapshot = useSoundboardStore.getState();
    const targetRoomKey = soundboardRoomStateKey(clientId, roomId);
    const recordError = (error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      setLoadError((prev) => prev ?? msg);
    };
    if (!snapshot.roomStateByKey[targetRoomKey]) {
      void loadRoomSoundboardState(clientId, roomId).catch(recordError);
    }
    if (!snapshot.accountStateByClient[clientId]) {
      void loadAccountSoundboardState(clientId).catch(recordError);
    }
    void loadPickerCatalog(clientId, roomId, { force: true }).catch(recordError);
  }, [clientId, loadAccountSoundboardState, loadPickerCatalog, loadRoomSoundboardState, roomId]);

  const favoritesLabel = t("soundboard.popover.sections.favorites", { defaultValue: "Favorites" });
  const personalLabel = t("soundboard.popover.sections.personal", { defaultValue: "Personal" });
  const favorites = accountState?.preferences.favorites;

  const pickerModel = useMemo(
    () =>
      buildSoundboardPickerModel({
        catalog: pickerCatalog,
        activeRoomId: roomId,
        favorites: favorites ?? [],
        maxFavoriteSlots: soundboardFavoriteCommandIds.length,
        collapsedSectionIds,
        searchQuery,
        favoritesLabel,
        personalLabel,
      }),
    [collapsedSectionIds, favorites, favoritesLabel, personalLabel, pickerCatalog, roomId, searchQuery],
  );
  const { rows, railItems, allEntries, favoriteSet, favoriteSlotByKey, isSearching } = pickerModel;

  const predecodeCandidates = useMemo(
    () => collectPickerPredecodeSounds(pickerCatalog, roomId, favorites ?? [], PREDECODE_OPEN_LIMIT),
    [favorites, pickerCatalog, roomId],
  );

  const resolvedActiveSectionId = useMemo(() => {
    if (railItems.length === 0) return null;
    if (activeSectionId !== null && railItems.some((item) => item.id === activeSectionId)) {
      return activeSectionId;
    }
    return railItems[0]?.id ?? null;
  }, [activeSectionId, railItems]);

  useEffect(() => {
    const pendingSectionId = pendingJumpSectionIdRef.current;
    if (!pendingSectionId) return;
    pendingJumpSectionIdRef.current = null;
    const target = railItems.find((item) => item.id === pendingSectionId);
    if (target) {
      programmaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_LOCK_MS;
      listRef.current?.scrollToIndex(target.rowIndex, { align: "start" });
    }
  }, [railItems]);

  useEffect(() => {
    const wasSearching = wasSearchingRef.current;
    wasSearchingRef.current = isSearching;
    if (isSearching && rows.length > 0) {
      listRef.current?.scrollToIndex(0);
    } else if (wasSearching && !isSearching) {
      setActiveSectionId(null);
      programmaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_LOCK_MS;
      if (rows.length > 0) {
        listRef.current?.scrollToIndex(0);
      }
    }
  }, [isSearching, rows.length, searchQuery]);

  useEffect(() => {
    if (!isOpen || !clientId || isDeafened || isMuted || masterVolume <= 0 || !effectivePolicy.enabled) {
      return;
    }
    const session = predecodeSessionRef.current;
    for (const sound of predecodeCandidates) {
      const cacheKey = soundboardDecodedCacheKey(clientId, sound.item.url, sound.item.sha256, roomId);
      if (failedPredecodeKeysRef.current.has(cacheKey)) continue;
      void soundboardAudioEngine
        .predecode(cacheKey, {
          accountId: clientId,
          mxc: sound.item.url,
          sha256: sound.item.sha256,
          roomId,
        })
        .then((decoded) => {
          if (!decoded && predecodeSessionRef.current === session) failedPredecodeKeysRef.current.add(cacheKey);
        })
        .catch(() => {
          if (predecodeSessionRef.current === session) failedPredecodeKeysRef.current.add(cacheKey);
        });
    }
  }, [clientId, effectivePolicy.enabled, isDeafened, isMuted, isOpen, masterVolume, predecodeCandidates, roomId]);

  const getDisabledReason = useCallback(
    (entry: SoundboardPickerSoundEntry): string | null => {
      if (!canPublish) {
        return t("soundboard.popover.disabled.noPublishData", {
          defaultValue: "Your permissions in this call do not allow soundboard audio",
        });
      }
      if (!effectivePolicy.enabled) {
        return t("soundboard.popover.disabled.roomDisabled", {
          defaultValue: "Soundboard is disabled in this room",
        });
      }
      if (entry.sound.is_external && !effectivePolicy.allow_external_sounds) {
        return t("soundboard.popover.disabled.externalDisallowed", {
          defaultValue: "External sounds are disabled in this room",
        });
      }
      return null;
    },
    [canPublish, effectivePolicy.allow_external_sounds, effectivePolicy.enabled, t],
  );

  const handleAudition = useCallback(
    (entry: SoundboardPickerSoundEntry) => {
      const scalar = soundboardMasterVolumeToScalar(masterVolume);
      const previewVolume = scalar > 0 ? scalar : 0.7;
      void soundboardAudioEngine
        .previewSound({
          cacheKey: soundboardDecodedCacheKey(clientId, entry.sound.item.url, entry.sound.item.sha256, roomId),
          source: { accountId: clientId, mxc: entry.sound.item.url, sha256: entry.sound.item.sha256, roomId },
          volume: entry.sound.item.volume,
          previewVolume,
        })
        .catch((error) => {
          console.warn("[soundboard-popover] Local audition failed", { error });
          toast.error(error instanceof Error ? error.message : String(error));
        });
    },
    [clientId, masterVolume, roomId],
  );

  const handleTrigger = useCallback(
    async (entry: SoundboardPickerSoundEntry) => {
      if (getDisabledReason(entry) !== null) return;
      soundboardAudioEngine.stopPreview();
      setTriggeringKey(entry.key);
      try {
        await triggerSound({
          clientId,
          roomId,
          mxc: entry.sound.item.url,
          shortcode: entry.sound.item.shortcode,
          body: entry.displayName,
          emoji: entry.sound.item.emoji ?? null,
          emojiUrl: entry.sound.item.emoji_url ?? null,
          sha256: entry.sound.item.sha256 ?? null,
          volume: entry.sound.item.volume,
          durationMs: entry.sound.item.duration_ms ?? null,
          onLocalPlaybackError: (error) => {
            toast.error(error instanceof Error ? error.message : String(error));
          },
        });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      } finally {
        setTriggeringKey((prev) => (prev === entry.key ? null : prev));
      }
    },
    [clientId, getDisabledReason, roomId, triggerSound],
  );

  const handleToggleFavorite = useCallback(
    async (entry: SoundboardPickerSoundEntry) => {
      if (!accountState) return;
      const currentPrefs = accountState.preferences;
      const nextFavorites = favoriteSet.has(entry.key)
        ? currentPrefs.favorites.filter((ref) => soundboardFavoriteRefKey(ref) !== entry.key)
        : [
            ...currentPrefs.favorites,
            { room_id: entry.sound.room_id, pack_key: entry.sound.pack_key, shortcode: entry.sound.item.shortcode },
          ];
      try {
        await setPreferences(clientId, { ...currentPrefs, favorites: nextFavorites });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : String(error));
      }
    },
    [accountState, clientId, favoriteSet, setPreferences],
  );

  const handleToggleSection = useCallback((sectionId: string) => {
    setCollapsedSectionIds((prev) => {
      const next = new Set(prev);
      if (next.has(sectionId)) next.delete(sectionId);
      else next.add(sectionId);
      return next;
    });
  }, []);

  const handleSelectRailSection = useCallback(
    (sectionId: string) => {
      setActiveSectionId(sectionId);
      programmaticScrollUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_LOCK_MS;
      if (collapsedSectionIds.has(sectionId)) {
        pendingJumpSectionIdRef.current = sectionId;
        setCollapsedSectionIds((prev) => {
          const next = new Set(prev);
          next.delete(sectionId);
          return next;
        });
        return;
      }
      const target = railItems.find((item) => item.id === sectionId);
      if (target) listRef.current?.scrollToIndex(target.rowIndex, { align: "start" });
    },
    [collapsedSectionIds, railItems],
  );

  const handleListScroll = useCallback(
    (offset: number) => {
      if (isSearching || Date.now() < programmaticScrollUntilRef.current) return;
      const handle = listRef.current;
      if (!handle) return;
      const nextSectionId = resolveScrollActiveSectionId({
        offset,
        scrollSize: handle.scrollSize,
        viewportSize: handle.viewportSize,
        findItemIndex: (probe) => handle.findItemIndex(probe),
        rows,
        railItems,
      });
      if (nextSectionId) setActiveSectionId(nextSectionId);
    },
    [isSearching, railItems, rows],
  );

  const handleStopAll = useCallback(() => {
    soundboardAudioEngine.stopPreview();
    stopAllLocal();
    void stopAllOwn(clientId, roomId).catch(() => undefined);
  }, [clientId, roomId, stopAllLocal, stopAllOwn]);

  const roomPackDefaultName = t("soundboard.popover.roomPackDefaultName", { defaultValue: "Room Soundboard" });
  const personalPackDefaultName = t("soundboard.popover.personalPackDefaultName", { defaultValue: "Personal Sounds" });
  const uploadTarget = useMemo(
    () =>
      resolveUploadTargetInfo({
        roomState,
        accountState,
        roomPackFallbackName: roomPackDefaultName,
        personalPackFallbackName: personalPackDefaultName,
      }),
    [accountState, personalPackDefaultName, roomPackDefaultName, roomState],
  );

  const handleUploadSubmit = useCallback(
    async (payload: SoundboardUploadSubmitPayload) => {
      if (!payload.audioBytes) return;
      const finishUpload = () => {
        void loadPickerCatalog(clientId, roomId, { force: true }).catch(() => undefined);
        toast.success(
          t("soundboard.upload.addedToast", { defaultValue: "Added {{name}} to soundboard", name: payload.body }),
        );
      };

      let targetRoomPackKey = uploadTarget.editableRoomPackKey;
      if (!targetRoomPackKey && roomState?.can_edit) {
        const createdState = await createRoomPack(clientId, roomId, roomPackDefaultName);
        targetRoomPackKey = createdState.packs[0]?.pack_key ?? null;
      }
      if (targetRoomPackKey) {
        await addRoomSound(
          clientId, roomId, targetRoomPackKey, payload.shortcode, payload.body, payload.audioBytes,
          payload.emoji, payload.emojiUrl, payload.volume, payload.durationMs, payload.encryptAudio,
        );
        finishUpload();
        return;
      }

      let targetPersonalPackKey = uploadTarget.firstPersonalPackKey;
      if (!targetPersonalPackKey) {
        const createdAccount = await createPersonalPack(clientId, personalPackDefaultName);
        targetPersonalPackKey = createdAccount.personal_packs[0]?.pack_key ?? null;
      }
      if (!targetPersonalPackKey) {
        throw new Error(
          t("soundboard.upload.errors.noTargetPack", {
            defaultValue: "Could not find or create a soundboard pack.",
          }),
        );
      }

      await addPersonalSound(
        clientId, targetPersonalPackKey, payload.shortcode, payload.body, payload.audioBytes,
        payload.emoji, payload.emojiUrl, payload.volume, payload.durationMs,
      );
      finishUpload();
    },
    [
      addPersonalSound, addRoomSound, clientId, createPersonalPack, createRoomPack, loadPickerCatalog,
      personalPackDefaultName, roomId, roomPackDefaultName, roomState?.can_edit, t,
      uploadTarget.editableRoomPackKey, uploadTarget.firstPersonalPackKey,
    ],
  );

  const isLoading =
    (loadingPickerCatalog && !pickerCatalog)
    || (!pickerCatalog && ((loadingRoom && !roomState) || (loadingAccount && !accountState)));

  let statusBanner: string | null = null;
  if (!canPublish) {
    statusBanner = t("soundboard.popover.disabled.noPublishData", {
      defaultValue: "Your permissions in this call do not allow soundboard audio",
    });
  } else if (!effectivePolicy.enabled) {
    statusBanner = t("soundboard.popover.disabled.roomDisabled", {
      defaultValue: "Soundboard is disabled in this room",
    });
  }

  const renderRow = useCallback(
    (row: SoundboardPickerRow) => {
      if (row.kind === "section-header") {
        return (
          <div key={row.key} role="listitem">
            <SoundboardSectionHeading
              clientId={clientId}
              sectionId={row.sectionId}
              sectionKind={row.sectionKind}
              displayName={row.displayName}
              avatarUrl={row.avatarUrl}
              sourceId={row.sourceId}
              roomKind={row.roomKind}
              isEncrypted={row.isEncrypted}
              isCollapsed={row.isCollapsed}
              isFirstSection={row.isFirstSection}
              onToggle={handleToggleSection}
            />
          </div>
        );
      }
      if (row.kind === "room-subheader") {
        return (
          <div key={row.key} role="listitem">
            <SoundboardRoomSubheading
              clientId={clientId}
              roomId={row.roomId}
              displayName={row.displayName}
              avatarUrl={row.avatarUrl}
              roomKind={row.roomKind}
              isActiveRoom={row.isActiveRoom}
              isEncrypted={row.isEncrypted}
            />
          </div>
        );
      }
      return (
        <div
          key={row.key}
          role="listitem"
          data-slot="soundboard-grid-row"
          data-section-id={row.sectionId}
          className="grid grid-cols-3 gap-1.5 pb-1.5"
        >
          {row.entries.map((entry) => {
            const favoriteSlotNumber = row.showFavoriteSlotBadge ? (favoriteSlotByKey.get(entry.key) ?? null) : null;
            const boundShortcutTrigger =
              favoriteSlotNumber !== null ? (favoriteSlotShortcutByNumber.get(favoriteSlotNumber) ?? null) : null;
            return (
              <SoundboardTile
                key={`${row.sectionId}::${entry.key}`}
                clientId={clientId}
                entry={entry}
                disabledReason={getDisabledReason(entry)}
                isTriggering={triggeringKey === entry.key}
                isFavorite={favoriteSet.has(entry.key)}
                favoriteDisabled={!accountState || loadingAccount}
                favoriteSlotNumber={favoriteSlotNumber}
                boundShortcutTrigger={boundShortcutTrigger}
                onTrigger={(target) => { void handleTrigger(target); }}
                onAudition={handleAudition}
                onToggleFavorite={(target) => { void handleToggleFavorite(target); }}
              />
            );
          })}
        </div>
      );
    },
    [
      accountState, clientId, favoriteSet, favoriteSlotByKey, favoriteSlotShortcutByNumber,
      getDisabledReason, handleAudition, handleToggleFavorite, handleToggleSection, handleTrigger,
      loadingAccount, triggeringKey,
    ],
  );

  let bodyContent: ReactNode;
  if (isLoading) {
    bodyContent = (
      <div className="flex h-full w-full items-center justify-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
        <span>{t("soundboard.popover.loading", { defaultValue: "Loading sounds…" })}</span>
      </div>
    );
  } else if (loadError && allEntries.length === 0) {
    bodyContent = (
      <div role="alert" className="flex h-full w-full flex-col items-center justify-center gap-2 px-4 text-center text-xs text-destructive">
        <span className="line-clamp-2">{loadError}</span>
        <Button type="button" size="xs" variant="outline" onClick={handleRetryLoad}>
          {t("common.actions.retry", { defaultValue: "Retry" })}
        </Button>
      </div>
    );
  } else if (!isSearching && rows.length === 0) {
    bodyContent = (
      <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 px-4 text-center text-xs text-muted-foreground">
        <Music2 className="size-5 opacity-60" aria-hidden="true" />
        <span>{t("soundboard.popover.emptyCatalog", { defaultValue: "No sounds available yet." })}</span>
      </div>
    );
  } else {
    bodyContent = (
      <>
        {!isSearching && railItems.length > 0 ? (
          <SoundboardMiniRail
            clientId={clientId}
            items={railItems}
            activeSectionId={resolvedActiveSectionId}
            onSelectSection={handleSelectRailSection}
          />
        ) : null}

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {isSearching && rows.length === 0 ? (
            <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 px-4 text-center text-xs text-muted-foreground">
              <Music2 className="size-5 opacity-60" aria-hidden="true" />
              <span>{t("soundboard.popover.noSearchResults", { defaultValue: "No sounds match your search." })}</span>
            </div>
          ) : (
            <VList
              ref={listRef}
              data={rows}
              itemSize={VLIST_ROW_SIZE_HINT}
              bufferSize={VLIST_BUFFER_SIZE}
              onScroll={handleListScroll}
              role="list"
              aria-label={t("soundboard.popover.listAria", { defaultValue: "Soundboard clips" })}
              style={{ scrollBehavior: "auto" }}
              className="box-border h-full w-full min-h-0 px-2.5 py-2 scrollbar-thin scrollbar-track-transparent scrollbar-thumb-muted"
              {...VLIST_SCROLL_INSTANT_PROPS}
            >
              {(row) => renderRow(row)}
            </VList>
          )}
        </div>
      </>
    );
  }

  return (
    <>
      <Popover open={isOpen} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
        <PopoverContent
          side={side}
          align={align}
          sideOffset={sideOffset}
          onCloseAutoFocus={onCloseAutoFocus}
          data-slot="soundboard-popover"
          className="w-[32rem] max-w-[calc(100vw-2rem)] select-none p-0"
        >
          <div className="flex flex-col">
            <div className="space-y-2 border-b border-border/70 p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="text-sm font-semibold text-foreground">
                    {t("soundboard.popover.title", { defaultValue: "Soundboard" })}
                  </span>
                  {compatFallbackActive ? (
                    <SimpleTooltip
                      content={t("soundboard.popover.compatFallbackTooltip", {
                        defaultValue:
                          "Legacy audio compatibility is active because at least one peer in this call does not support MSC4577 soundboard playback.",
                      })}
                    >
                      <span tabIndex={0} className="inline-flex">
                        <Badge
                          variant="secondary"
                          data-slot="soundboard-compat-fallback-badge"
                          className="gap-1 px-1.5 py-0 text-[10px] font-medium"
                        >
                          <Radio className="size-2.5 shrink-0" aria-hidden="true" />
                          {t("soundboard.popover.compatFallbackBadge", { defaultValue: "Legacy audio" })}
                        </Badge>
                      </span>
                    </SimpleTooltip>
                  ) : null}
                </div>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    handleOpenChange(false);
                    setUploadOpen(true);
                  }}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  {t("soundboard.popover.addSound", { defaultValue: "Add Sound" })}
                </Button>
              </div>

              <div className="relative">
                <Search
                  aria-hidden="true"
                  className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.currentTarget.value)}
                  placeholder={t("soundboard.popover.searchPlaceholder", { defaultValue: "Search sounds…" })}
                  aria-label={t("soundboard.popover.searchAria", { defaultValue: "Search soundboard clips" })}
                  className="h-8 select-text pl-8 text-xs"
                />
              </div>
            </div>

            {loadError && allEntries.length > 0 ? (
              <div
                role="alert"
                className="flex items-center justify-between gap-2 border-b border-border/60 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
              >
                <span className="min-w-0 truncate">{loadError}</span>
                <Button type="button" size="xs" variant="outline" onClick={handleRetryLoad}>
                  {t("common.actions.retry", { defaultValue: "Retry" })}
                </Button>
              </div>
            ) : null}

            {statusBanner ? (
              <div role="status" className="border-b border-border/60 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                {statusBanner}
              </div>
            ) : null}

            <div className="flex h-[21rem] max-h-[min(22rem,55vh)] min-h-0">{bodyContent}</div>

            <SoundboardPopoverFooter
              masterVolume={masterVolume}
              isMuted={isMuted}
              onToggleMuted={toggleMuted}
              onMasterVolumeChange={setMasterVolume}
              onStopAll={handleStopAll}
            />
          </div>
        </PopoverContent>
      </Popover>

      {uploadOpen ? (
        <SoundboardUploadDialog
          open={uploadOpen}
          onOpenChange={setUploadOpen}
          mode="create"
          scope={uploadTarget.scope}
          isEncryptedRoom={uploadTarget.isEncryptedRoom}
          clientId={clientId}
          roomId={roomId}
          packName={uploadTarget.targetPackName}
          existingShortcodes={uploadTarget.existingShortcodes}
          onSubmit={handleUploadSubmit}
        />
      ) : null}
    </>
  );
}
