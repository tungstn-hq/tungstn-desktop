import type {
  Permissions,
  RoomBridgeState,
  RoomKnockRequests,
  RoomPollHistoryState,
  RoomSummary,
  RoomVersionsCapability,
} from "@/core/types";

export interface RoomSettingsContext {
  capabilities: {
    roomVersions: RoomVersionsCapability | null;
  };
  bridgeState: RoomBridgeState | null;
  bridgeStateError: string | null;
  close: () => void;
  isLoadingBridgeState: boolean;
  isLoadingKnockRequests: boolean;
  isLoadingPollHistoryState: boolean;
  knockRequests: RoomKnockRequests | null;
  knockRequestsError: string | null;
  openGlobalNotificationSettings: () => void;
  permissions: Permissions | null;
  pollHistoryState: RoomPollHistoryState | null;
  pollHistoryStateError: string | null;
  preferences: {
    developerMode: boolean;
  };
  reloadBridgeState: () => Promise<void>;
  reloadKnockRequests: () => Promise<void>;
  reloadPermissions: () => Promise<void>;
  reloadPollHistoryState: () => Promise<void>;
  reloadRoom: () => Promise<void>;
  reloadSpaces: () => Promise<void>;
  room: RoomSummary;
}
