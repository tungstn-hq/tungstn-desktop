import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onCoreEvent } from "@/core/bridge/events";
import * as roomBridge from "@/core/bridge/rooms";
import type { Permissions, RoomSummary, RoomVersionsCapability } from "@/core/types";
import { refreshRoomPermissions } from "@/features/permissions";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import type { RoomSettingsContext } from "./room-settings-context";

export function useRoomSettingsContext(
  room: RoomSummary,
  onClose: () => void,
  onOpenGlobalNotificationSettings: () => void = () => undefined,
): RoomSettingsContext {
  const fetchRooms = useRoomStore((state) => state.fetchRooms);
  const fetchSpaces = useSpaceStore((state) => state.fetchSpaces);
  const developerMode = usePreference<boolean>(preferenceKeys.developerMode, false);
  const [permissions, setPermissions] = useState<Permissions | null>(null);
  const [knockRequests, setKnockRequests] = useState<RoomSettingsContext["knockRequests"]>(null);
  const [knockRequestsError, setKnockRequestsError] = useState<string | null>(null);
  const [isLoadingKnockRequests, setIsLoadingKnockRequests] = useState(true);
  const [bridgeState, setBridgeState] = useState<RoomSettingsContext["bridgeState"]>(null);
  const [bridgeStateError, setBridgeStateError] = useState<string | null>(null);
  const [isLoadingBridgeState, setIsLoadingBridgeState] = useState(true);
  const [pollHistoryState, setPollHistoryState] =
    useState<RoomSettingsContext["pollHistoryState"]>(null);
  const [pollHistoryStateError, setPollHistoryStateError] = useState<string | null>(null);
  const [isLoadingPollHistoryState, setIsLoadingPollHistoryState] = useState(true);
  const [roomVersionsCapability, setRoomVersionsCapability] = useState<RoomVersionsCapability | null>(null);

  const reloadRoom = useCallback(async () => {
    await fetchRooms(room.client_id);
  }, [fetchRooms, room.client_id]);

  const reloadSpaces = useCallback(async () => {
    await fetchSpaces(room.client_id);
  }, [fetchSpaces, room.client_id]);

  const permissionsRevisionRef = useRef(0);
  const reloadPermissions = useCallback(async () => {
    const revision = ++permissionsRevisionRef.current;
    const entry = await refreshRoomPermissions(room.client_id, room.room_id);
    if (permissionsRevisionRef.current !== revision || entry.status === "loading") return;
    setPermissions(entry.status === "ready" ? entry.value : null);
  }, [room.client_id, room.room_id]);

  const mountedRef = useRef(true);
  const knockRevisionRef = useRef(0);
  const prevKnockTargetRef = useRef<string>(`${room.client_id}:${room.room_id}`);

  const reloadKnockRequests = useCallback(async () => {
    const revision = ++knockRevisionRef.current;
    setIsLoadingKnockRequests(true);
    try {
      const next = await roomBridge.getRoomKnockRequests(room.client_id, room.room_id);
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
  }, [room.client_id, room.room_id]);

  const reloadBridgeState = useCallback(async () => {
    setIsLoadingBridgeState(true);
    setBridgeStateError(null);
    try {
      setBridgeState(await roomBridge.getRoomBridgeState(room.client_id, room.room_id));
    } catch (e) {
      setBridgeState(null);
      setBridgeStateError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsLoadingBridgeState(false);
    }
  }, [room.client_id, room.room_id]);

  const reloadPollHistoryState = useCallback(async () => {
    setIsLoadingPollHistoryState(true);
    setPollHistoryStateError(null);
    try {
      setPollHistoryState(
        await roomBridge.getRoomPollHistoryState(room.client_id, room.room_id),
      );
    } catch (e) {
      setPollHistoryState(null);
      setPollHistoryStateError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsLoadingPollHistoryState(false);
    }
  }, [room.client_id, room.room_id]);

  useEffect(() => {
    let cancelled = false;

    void roomBridge
      .getRoomVersionsCapability(room.client_id)
      .then((capability) => {
        if (!cancelled) setRoomVersionsCapability(capability);
      })
      .catch(() => {
        if (!cancelled) setRoomVersionsCapability(null);
      });

    return () => {
      cancelled = true;
    };
  }, [room.client_id]);

  useEffect(() => {
    void reloadPermissions();
  }, [reloadPermissions]);

  useEffect(() => {
    mountedRef.current = true;
    const targetKey = `${room.client_id}:${room.room_id}`;
    if (prevKnockTargetRef.current !== targetKey) {
      prevKnockTargetRef.current = targetKey;
      setKnockRequests(null);
      setKnockRequestsError(null);
      setIsLoadingKnockRequests(true);
    }

    const unsubscribe = onCoreEvent((event) => {
      if (
        event.domain === "ResyncNeeded"
        || (event.domain === "RoomUpdated"
          && event.payload.client_id === room.client_id
          && event.payload.room_id === room.room_id)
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
  }, [reloadKnockRequests, room.client_id, room.room_id]);

  useEffect(() => {
    void reloadBridgeState();
  }, [reloadBridgeState]);

  useEffect(() => {
    void reloadPollHistoryState();
  }, [reloadPollHistoryState]);

  return useMemo(
    () => ({
      capabilities: {
        roomVersions: roomVersionsCapability,
      },
      bridgeState,
      bridgeStateError,
      close: onClose,
      isLoadingBridgeState,
      isLoadingKnockRequests,
      isLoadingPollHistoryState,
      knockRequests,
      knockRequestsError,
      openGlobalNotificationSettings: onOpenGlobalNotificationSettings,
      permissions,
      pollHistoryState,
      pollHistoryStateError,
      preferences: {
        developerMode: developerMode.value,
      },
      reloadBridgeState,
      reloadKnockRequests,
      reloadPermissions,
      reloadPollHistoryState,
      reloadRoom,
      reloadSpaces,
      room,
    }),
    [
      bridgeState,
      bridgeStateError,
      developerMode.value,
      isLoadingBridgeState,
      isLoadingKnockRequests,
      isLoadingPollHistoryState,
      knockRequests,
      knockRequestsError,
      onClose,
      onOpenGlobalNotificationSettings,
      permissions,
      pollHistoryState,
      pollHistoryStateError,
      reloadBridgeState,
      reloadKnockRequests,
      reloadPermissions,
      reloadPollHistoryState,
      reloadRoom,
      reloadSpaces,
      room,
      roomVersionsCapability,
    ],
  );
}
