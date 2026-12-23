import { useCallback, useEffect, useMemo, useState } from "react";
import * as spaceBridge from "@/core/bridge/spaces";
import type { SpaceSettingsState, SpaceSummary } from "@/core/types";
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

  const reloadRooms = useCallback(async () => {
    await fetchRooms(space.client_id);
  }, [fetchRooms, space.client_id]);

  const reloadSpaces = useCallback(async () => {
    await fetchSpaces(space.client_id);
  }, [fetchSpaces, space.client_id]);

  useEffect(() => {
    void reloadSettings();
  }, [reloadSettings]);

  return useMemo(
    () => ({
      close: onClose,
      isLoadingSettings,
      reloadRooms,
      reloadSettings,
      reloadSpaces,
      settings,
      settingsError,
      space,
    }),
    [
      isLoadingSettings,
      onClose,
      reloadRooms,
      reloadSettings,
      reloadSpaces,
      settings,
      settingsError,
      space,
    ],
  );
}

