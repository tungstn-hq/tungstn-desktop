import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onCoreEvent } from "@/core/bridge/events";
import * as roomBridge from "@/core/bridge/rooms";
import * as spaceBridge from "@/core/bridge/spaces";
import type { RoomKnockRequests, SpaceSettingsState, SpaceSummary } from "@/core/types";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import type { SpaceSettingsContext } from "./space-settings-context";

export function useSpaceSettingsContext(
  space: SpaceSummary,
  onClose: () => void,
): SpaceSettingsContext {
  const fetchRooms = useRoomStore((state) => state.fetchRooms);
  const fetchSpaces = useSpaceStore((state) => state.fetchSpaces);
  const [settings, setSettings] = useState<SpaceSettingsState | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [isLoadingSettings, setIsLoadingSettings] = useState(true);
  const [knockRequests, setKnockRequests] = useState<RoomKnockRequests | null>(null);
  const [knockRequestsError, setKnockRequestsError] = useState<string | null>(null);
  const [isLoadingKnockRequests, setIsLoadingKnockRequests] = useState(true);
  const mountedRef = useRef(true);
  const knockRevisionRef = useRef(0);
  const prevTargetRef = useRef<string>(`${space.client_id}:${space.space_id}`);

  const reloadSettings = useCallback(async () => {
    setIsLoadingSettings(true);
    setSettingsError(null);
    try {
      setSettings(await spaceBridge.getSpaceSettings(space.client_id, space.space_id));
    } catch (e) {
      setSettingsError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsLoadingSettings(false);
    }
  }, [space.client_id, space.space_id]);

  const reloadKnockRequests = useCallback(async () => {
    const revision = ++knockRevisionRef.current;
    setIsLoadingKnockRequests(true);
    try {
      const next = await roomBridge.getRoomKnockRequests(space.client_id, space.space_id);
      if (!mountedRef.current || knockRevisionRef.current !== revision) return;
      setKnockRequests(next);
      setKnockRequestsError(null);
    } catch (e) {
      if (!mountedRef.current || knockRevisionRef.current !== revision) return;
      setKnockRequests(null);
      setKnockRequestsError(e instanceof Error ? e.message : String(e));
    } finally {
      if (mountedRef.current && knockRevisionRef.current === revision) {
        setIsLoadingKnockRequests(false);
      }
    }
  }, [space.client_id, space.space_id]);

  const reloadRooms = useCallback(async () => {
    await fetchRooms(space.client_id);
  }, [fetchRooms, space.client_id]);

  const reloadSpaces = useCallback(async () => {
    await fetchSpaces(space.client_id);
  }, [fetchSpaces, space.client_id]);

  useEffect(() => {
    void reloadSettings();
  }, [reloadSettings]);

  useEffect(() => {
    mountedRef.current = true;
    const targetKey = `${space.client_id}:${space.space_id}`;
    if (prevTargetRef.current !== targetKey) {
      prevTargetRef.current = targetKey;
      setKnockRequests(null);
      setKnockRequestsError(null);
      setIsLoadingKnockRequests(true);
    }

    const unsubscribe = onCoreEvent((event) => {
      if (
        event.domain === "ResyncNeeded"
        || (event.domain === "RoomUpdated"
          && event.payload.client_id === space.client_id
          && event.payload.room_id === space.space_id)
      ) {
        void reloadKnockRequests();
      }
    });

    void reloadKnockRequests();

    return () => {
      mountedRef.current = false;
      knockRevisionRef.current += 1;
      unsubscribe();
    };
  }, [reloadKnockRequests, space.client_id, space.space_id]);

  return useMemo(
    () => ({
      close: onClose,
      isLoadingKnockRequests,
      isLoadingSettings,
      knockRequests,
      knockRequestsError,
      reloadKnockRequests,
      reloadRooms,
      reloadSettings,
      reloadSpaces,
      settings,
      settingsError,
      space,
    }),
    [
      isLoadingKnockRequests,
      isLoadingSettings,
      knockRequests,
      knockRequestsError,
      onClose,
      reloadKnockRequests,
      reloadRooms,
      reloadSettings,
      reloadSpaces,
      settings,
      settingsError,
      space,
    ],
  );
}
