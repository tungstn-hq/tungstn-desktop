import type { SpaceSettingsState, SpaceSummary } from "@/core/types";

export interface SpaceSettingsContext {
  close: () => void;
  isLoadingSettings: boolean;
  reloadRooms: () => Promise<void>;
  reloadSettings: () => Promise<void>;
  reloadSpaces: () => Promise<void>;
  settings: SpaceSettingsState | null;
  settingsError: string | null;
  space: SpaceSummary;
}

