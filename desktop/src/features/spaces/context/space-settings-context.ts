import type { RoomKnockRequests, SpaceSettingsState, SpaceSummary } from "@/core/types";

export interface SpaceSettingsContext {
  close: () => void;
  isLoadingKnockRequests: boolean;
  isLoadingSettings: boolean;
  knockRequests: RoomKnockRequests | null;
  knockRequestsError: string | null;
  reloadKnockRequests: () => Promise<void>;
  reloadRooms: () => Promise<void>;
  reloadSettings: () => Promise<void>;
  reloadSpaces: () => Promise<void>;
  settings: SpaceSettingsState | null;
  settingsError: string | null;
  space: SpaceSummary;
}
