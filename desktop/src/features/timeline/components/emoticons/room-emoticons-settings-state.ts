import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as profileBridge from "@/core/bridge/profile";
import * as roomBridge from "@/core/bridge/rooms";
import { discardUploadGrant } from "@/core/platform/upload-files";
import {
  EmoticonUsage,
  type RoomEmoticonState,
  type TungstnEmojiMeta,
  type TungstnEmojiRepairRequest,
} from "@/core/types";
import { notifyEmoticonPacksChanged } from "@/shared/emoticons";
import { buildRoomEmoticonHealthSummary } from "./room-emoticon-utils";
import type { PACK_USAGE_OPTIONS } from "./room-emoticon-utils";

export interface EmoticonTargetRoom {
  client_id: string;
  room_id: string;
}

export type RoomEmoticonPackUsage = typeof PACK_USAGE_OPTIONS[number];

export interface RoomEmoticonCreatePackState {
  isOpen: boolean;
  name: string;
  usage: RoomEmoticonPackUsage;
  file: File | null;
  isBusy: boolean;
  canCreate: boolean;
  open: () => void;
  cancel: () => void;
  setName: (value: string) => void;
  setUsage: (value: RoomEmoticonPackUsage) => void;
  setFile: (value: File | null) => void;
  create: () => Promise<void>;
}

export interface RoomEmoticonDiagnosticsState {
  missingSidecarCount: number;
  orphanedMeta: TungstnEmojiMeta[];
  repairRequests: TungstnEmojiRepairRequest[];
  healthSummary: Record<string, number>;
  hasPacks: boolean;
  canRepairWithoutEdit: boolean;
  busyKey: string | null;
  synthesizeMissingSidecars: () => Promise<void>;
  relinkOrphan: (meta: TungstnEmojiMeta, newImageKey: string) => Promise<void>;
  clearRepairRequest: (emojiId: string) => Promise<void>;
}

const SYNTHESIS_REFRESH_ATTEMPTS = 8;
const SYNTHESIS_REFRESH_DELAY_MS = 750;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function packRefKey(packRef: { room_id: string; pack_state_key: string; image_key: string }): string {
  return `${packRef.room_id}\u0000${packRef.pack_state_key}\u0000${packRef.image_key}`;
}

export function useRoomEmoticonsSettings(room: EmoticonTargetRoom) {
  const [state, setState] = useState<RoomEmoticonState | null>(null);
  const [favoriteStateKeys, setFavoriteStateKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isCreatingPack, setIsCreatingPack] = useState(false);
  const [newPackName, setNewPackName] = useState("");
  const [newPackUsage, setNewPackUsage] = useState<RoomEmoticonPackUsage>(EmoticonUsage.All);
  const [newPackFile, setNewPackFile] = useState<File | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const newPackFileRef = useRef<File | null>(null);
  newPackFileRef.current = newPackFile;

  useEffect(() => () => {
    if (newPackFileRef.current) discardUploadGrant(newPackFileRef.current);
  }, []);

  const loadFavorites = useCallback(async () => {
    try {
      const accountState = await profileBridge.getAccountEmoticonState(room.client_id);
      const keys = new Set(
        accountState.global_packs
          .filter((entry) => entry.room_id === room.room_id)
          .map((entry) => entry.pack.state_key),
      );
      setFavoriteStateKeys(keys);
    } catch {
      setFavoriteStateKeys(new Set());
    }
  }, [room.client_id, room.room_id]);

  const reload = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent ?? false;
    if (!silent) setIsLoading(true);
    setError(null);
    try {
      const [nextState] = await Promise.all([
        roomBridge.getRoomEmoticonState(room.client_id, room.room_id),
        loadFavorites(),
      ]);
      setState(nextState);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (!silent) setIsLoading(false);
    }
  }, [loadFavorites, room.client_id, room.room_id]);

  const silentReload = useCallback(() => reload({ silent: true }), [reload]);

  useEffect(() => {
    void reload();
  }, [reload]);

  const sortedPacks = useMemo(
    () => [...(state?.packs ?? [])].sort((a, b) => a.name.localeCompare(b.name)),
    [state?.packs],
  );
  const repairRequests = state?.repair_requests ?? [];
  const repairRequestByEmojiId = useMemo(
    () => new Map(repairRequests.map((request) => [request.emoji_id, request])),
    [repairRequests],
  );

  const orphanedMeta = state?.orphaned_meta ?? [];
  const orphanedEmojiIds = useMemo(() => new Set(orphanedMeta.map((meta) => meta.emoji_id)), [orphanedMeta]);
  const emoticonHealthSummary = useMemo(
    () => buildRoomEmoticonHealthSummary(
      sortedPacks.flatMap((pack) => pack.emoticons),
      repairRequestByEmojiId,
      orphanedEmojiIds,
    ),
    [orphanedEmojiIds, repairRequestByEmojiId, sortedPacks],
  );

  const handleCreatePack = useCallback(async () => {
    const trimmedName = newPackName.trim();
    if (!trimmedName) return;
    setBusyKey("create-pack");
    setError(null);
    try {
      if (newPackFile) {
        await roomBridge.createRoomEmoticonPackFile(
          room.client_id,
          room.room_id,
          trimmedName,
          newPackUsage,
          newPackFile,
        );
      } else {
        await roomBridge.createRoomEmoticonPack(
          room.client_id,
          room.room_id,
          trimmedName,
          newPackUsage,
          undefined,
          undefined,
        );
      }
      setNewPackName("");
      setNewPackUsage(EmoticonUsage.All);
      setNewPackFile(null);
      setIsCreatingPack(false);
      notifyEmoticonPacksChanged();
      await silentReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  }, [newPackFile, newPackName, newPackUsage, room.client_id, room.room_id, silentReload]);

  const handleToggleFavoritePack = useCallback(async (packStateKey: string) => {
    const isFavorited = favoriteStateKeys.has(packStateKey);
    setBusyKey(`favorite-pack:${packStateKey}`);
    setError(null);
    try {
      if (isFavorited) {
        await profileBridge.removeGlobalEmoticonPack(room.client_id, room.room_id, packStateKey);
      } else {
        await profileBridge.addGlobalEmoticonPack(room.client_id, room.room_id, packStateKey);
      }
      setFavoriteStateKeys((current) => {
        const next = new Set(current);
        if (isFavorited) next.delete(packStateKey);
        else next.add(packStateKey);
        return next;
      });
      notifyEmoticonPacksChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  }, [favoriteStateKeys, room.client_id, room.room_id]);

  const handleSynthesizeMissingSidecars = useCallback(async () => {
    setBusyKey("synthesize-sidecars");
    setError(null);
    try {
      const expectedMissing = new Set((state?.missing_sidecars ?? []).map(packRefKey));
      await roomBridge.synthesizeRoomMissingEmoticonSidecars(room.client_id, room.room_id);
      let nextState = await roomBridge.getRoomEmoticonState(room.client_id, room.room_id);

      for (let attempt = 0; attempt < SYNTHESIS_REFRESH_ATTEMPTS; attempt += 1) {
        const stillMissingExpected = nextState.missing_sidecars.some((packRef) =>
          expectedMissing.has(packRefKey(packRef)),
        );
        if (!stillMissingExpected) break;

        await sleep(SYNTHESIS_REFRESH_DELAY_MS);
        nextState = await roomBridge.getRoomEmoticonState(room.client_id, room.room_id);
      }

      setState(nextState);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  }, [room.client_id, room.room_id, state?.missing_sidecars]);

  const handleRelinkOrphan = useCallback(async (meta: TungstnEmojiMeta, newImageKey: string) => {
    setBusyKey(`relink-${meta.emoji_id}`);
    setError(null);
    try {
      await roomBridge.relinkRoomEmoticonMetadata(room.client_id, room.room_id, meta.emoji_id, newImageKey);
      await silentReload();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  }, [room.client_id, room.room_id, silentReload]);

  const handleRequestRepair = useCallback(async (emojiId: string) => {
    setBusyKey(`request-repair:${emojiId}`);
    setError(null);
    try {
      const request = await roomBridge.requestRoomEmoticonRepair(room.client_id, room.room_id, emojiId);
      setState((current) =>
        current
          ? {
              ...current,
              repair_requests: [
                ...current.repair_requests.filter((entry) => entry.emoji_id !== request.emoji_id),
                request,
              ].sort((left, right) => left.requested_at - right.requested_at),
            }
          : current,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  }, [room.client_id, room.room_id]);

  const handleClearRepairRequest = useCallback(async (emojiId: string) => {
    setBusyKey(`clear-repair-request:${emojiId}`);
    setError(null);
    try {
      await roomBridge.deleteRoomEmoticonRepairRequest(room.client_id, room.room_id, emojiId);
      setState((current) =>
        current
          ? {
              ...current,
              repair_requests: current.repair_requests.filter((entry) => entry.emoji_id !== emojiId),
            }
          : current,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  }, [room.client_id, room.room_id]);

  const createPack: RoomEmoticonCreatePackState = {
    isOpen: isCreatingPack,
    name: newPackName,
    usage: newPackUsage,
    file: newPackFile,
    isBusy: busyKey === "create-pack",
    canCreate: newPackName.trim().length > 0,
    open: () => setIsCreatingPack(true),
    cancel: () => {
      if (newPackFile) discardUploadGrant(newPackFile);
      setIsCreatingPack(false);
      setNewPackName("");
      setNewPackUsage(EmoticonUsage.All);
      setNewPackFile(null);
    },
    setName: setNewPackName,
    setUsage: setNewPackUsage,
    setFile: setNewPackFile,
    create: handleCreatePack,
  };

  const diagnostics: RoomEmoticonDiagnosticsState = {
    missingSidecarCount: state?.missing_sidecars.length ?? 0,
    orphanedMeta,
    repairRequests,
    healthSummary: emoticonHealthSummary,
    hasPacks: sortedPacks.length > 0,
    canRepairWithoutEdit: Boolean(state?.can_repair && !state.can_edit),
    busyKey,
    synthesizeMissingSidecars: handleSynthesizeMissingSidecars,
    relinkOrphan: handleRelinkOrphan,
    clearRepairRequest: handleClearRepairRequest,
  };

  return {
    state,
    isLoading,
    error,
    setError,
    busyKey,
    setBusyKey,
    sortedPacks,
    favoriteStateKeys,
    repairRequestByEmojiId,
    orphanedEmojiIds,
    canEdit: state?.can_edit ?? false,
    canRepair: state?.can_repair ?? false,
    reload: silentReload,
    toggleFavoritePack: handleToggleFavoritePack,
    requestRepair: handleRequestRepair,
    clearRepairRequest: handleClearRepairRequest,
    createPack,
    diagnostics,
  };
}
