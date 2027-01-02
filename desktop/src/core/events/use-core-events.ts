import { retireSpaceContentsForClient } from "@/features/spaces/contents/controller/space-contents-controller-registry";
import { useEffect, useRef } from "react";
import { onCoreEvent } from "@/core/bridge/events";
import { runEmojiRepairWorker } from "@/core/bridge/emoji";
import type { AppEvent } from "@/core/types";
import { handlePresenceEvent } from "@/core/events/handlers/presence";
import { handleResyncEvent } from "@/core/events/handlers/resync";
import { handleRoomJoinProgressEvent } from "@/core/events/handlers/room-join-progress";
import { handleRoomsEvent } from "@/core/events/handlers/rooms";
import { handleSpacesEvent } from "@/core/events/handlers/spaces";
import { handleTimelineEvent } from "@/core/events/handlers/timeline";
import { handleVerificationEvent } from "@/core/events/handlers/verification";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { useIgnoredUsersStore } from "@/stores/ignored-users-store";
import { useNotificationStore } from "@/stores/notification-store";
import { usePresenceStore } from "@/stores/presence-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { useClientSyncStatusStore } from "@/stores/client-sync-status-store";
import {
  clearTimelineReadReceiptsForClient,
  useTimelineCoreEventActions,
} from "@/features/timeline/state/timeline-store-access";
import { clearMediaDownloadsForClient } from "@/features/timeline/renderers/media/use-media-download";
import { clearTextFilePreviewsForClient } from "@/features/timeline/renderers/media/use-text-file-preview";
import { useTypingStore } from "@/stores/typing-store";
import { useClientStore } from "@/stores/client-store";
import { workspaceGeneration } from "@/stores/workspace-generation";
import {
  useNativeMediaRuntimeStore,
  useRtcCallStore,
  useVoiceStore,
} from "@/features/voice";
import {
  getActiveVoiceSoundboardContext,
  useSoundboardAudioPreferenceStore,
  useSoundboardStore,
} from "@/features/soundboard";
import { useRoomPermissionsStore } from "@/features/permissions/room-permissions-store";
import {
  clearRoomPowerLevelTagsForClient,
  handleRoomPowerLevelTagsResync,
  handleRoomPowerLevelTagsRoomUpdated,
  invalidateRoomPowerLevelTags,
} from "@/features/room-members";
import { useVerificationStore } from "@/features/verification";
import { useJoinOperationStore } from "@/features/navigation";
import { bumpEmoticonPacksRevision } from "@/shared/emoticons";
import {
  clearEmoticonPacksForClient,
  invalidateEmoticonPacksForClient,
  invalidateEmoticonsForChange,
  invalidateSpaceEmoticons,
} from "@/shared/emoticon-packs-store";

const EMOTICONS_REFRESH_DEBOUNCE_MS = 250;

export function useCoreEvents() {
  const activeClientId = useClientStore((state) => state.activeClientId);
  const repairParticipationEnabled = usePreference<boolean>(
    activeClientId
      ? preferenceKeys.accountRepairParticipation(activeClientId)
      : "accounts.none.emoji.repair_participation",
    false,
  );
  const fetchRooms = useRoomStore((state) => state.fetchRooms);
  const upsertRoom = useRoomStore((state) => state.upsertRoom);
  const removeRoom = useRoomStore((state) => state.removeRoom);
  const fetchSpaces = useSpaceStore((state) => state.fetchSpaces);
  const upsertSpace = useSpaceStore((state) => state.upsertSpace);
  const removeSpace = useSpaceStore((state) => state.removeSpace);
  const hydrateNotifications = useNotificationStore((state) => state.hydrate);
  const applyRoomUnread = useNotificationStore((state) => state.applyRoomUnread);
  const applySpaceRailNotifications = useNotificationStore((state) => state.applySpaceRailNotifications);
  const applySpaceNotificationUpdateProgress = useNotificationStore(
    (state) => state.applySpaceNotificationUpdateProgress,
  );
  const clearNotificationClient = useNotificationStore((state) => state.clearClient);
  const invalidateRoomPermissions = useRoomPermissionsStore((state) => state.invalidateRoomPermissions);
  const resetRoomPermissions = useRoomPermissionsStore((state) => state.resetRoomPermissions);
  const applyIgnoredUsersChanged = useIgnoredUsersStore((state) => state.applyIgnoredUsersChanged);
  const fetchIgnoredUsers = useIgnoredUsersStore((state) => state.fetchIgnoredUsers);
  const refreshMyProfile = useClientStore((state) => state.refreshMyProfile);
  const applySessionInvalidated = useClientStore((state) => state.applySessionInvalidated);
  const loadClientSyncStatus = useClientSyncStatusStore((state) => state.loadClientSyncStatus);
  const applyClientSyncStatus = useClientSyncStatusStore((state) => state.applyClientSyncStatus);
  const clearClientSyncStatus = useClientSyncStatusStore((state) => state.clearClientSyncStatus);
  const {
    applyDiffs,
    applyReadReceiptsUpdated,
    applyRoomReadMarkerUpdated,
    threadRootChanged,
    applyThreadDiffs,
    resyncOpenTimelines,
  } = useTimelineCoreEventActions();
  const setTypingUsers = useTypingStore((state) => state.setTypingUsers);
  const applyVerificationSession = useVerificationStore((state) => state.applySession);
  const removeVerificationClient = useVerificationStore((state) => state.removeClient);
  const applyRoomJoinProgress = useJoinOperationStore((state) => state.applyProgress);
  const clearRoomJoinClient = useJoinOperationStore((state) => state.clearClient);
  const setPresence = usePresenceStore((state) => state.setPresence);
  const applySessionEnded = useVoiceStore((state) => state.applySessionEnded);
  const applyE2eeStatus = useVoiceStore((state) => state.applyE2eeStatus);
  const applyMediaSnapshot = useVoiceStore((state) => state.applyMediaSnapshot);
  const applyRoomVoiceParticipantsChanged = useVoiceStore(
    (state) => state.applyRoomVoiceParticipantsChanged,
  );
  const applyExternalFocusConsentRequired = useVoiceStore(
    (state) => state.applyExternalFocusConsentRequired,
  );
  const applyScreenShareRuntime = useNativeMediaRuntimeStore(
    (state) => state.applyScreenShareRuntime,
  );
  const applyActiveSpeakers = useNativeMediaRuntimeStore(
    (state) => state.applyActiveSpeakers,
  );
  const clearNativeMediaRuntimeSession = useNativeMediaRuntimeStore(
    (state) => state.clearSession,
  );
  const applyE2eeVerificationRequired = useVoiceStore((state) => state.applyE2eeVerificationRequired);
  const applyE2eeError = useVoiceStore((state) => state.applyE2eeError);
  const applyVoiceRtcCallDeclined = useVoiceStore((state) => state.applyRtcCallDeclined);
  const applyRtcCallIncoming = useRtcCallStore((s) => s.applyIncoming);
  const applyRtcCallDeclined = useRtcCallStore((s) => s.applyDeclined);
  const refreshDirectRoomCall = useRtcCallStore((s) => s.refreshDirectRoomCall);
  const clearRoomCall = useRtcCallStore((s) => s.clearRoomCall);
  const purgeExpired = usePresenceStore((state) => state.purgeExpired);
  const lastRepairRunByClientRef = useRef<Record<string, number>>({});
  const emoticonsRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingEmoticonChangeRoomIdsRef = useRef<Set<string | null>>(new Set());

  useEffect(() => {
    const id = setInterval(purgeExpired, 30_000);
    return () => clearInterval(id);
  }, [purgeExpired]);

  useEffect(() => {
    if (!activeClientId) return;
    void fetchIgnoredUsers(activeClientId);
  }, [activeClientId, fetchIgnoredUsers]);

  useEffect(() => {
    if (!activeClientId) return;
    void loadClientSyncStatus(activeClientId);
  }, [activeClientId, loadClientSyncStatus]);

  useEffect(() => {
    const generation = workspaceGeneration();
    const unlisten = onCoreEvent((event: AppEvent) => {
      if (event.domain === "SessionInvalidated") {
        applySessionInvalidated(
          event.payload.client_id,
          event.payload.soft_logout,
          event.payload.message,
        );
        return;
      }

      if (event.domain === "IgnoredUsersChanged") {
        applyIgnoredUsersChanged(event.payload.client_id, event.payload.user_ids);
        return;
      }

      if (event.domain === "ClientSyncStatusChanged") {
        applyClientSyncStatus(event.payload.status);
        return;
      }

      if (event.domain === "ClientRemoved") {
        retireSpaceContentsForClient(event.payload.client_id);
        clearClientSyncStatus(event.payload.client_id);
        clearTimelineReadReceiptsForClient(event.payload.client_id);
        clearTextFilePreviewsForClient(event.payload.client_id);
        clearMediaDownloadsForClient(event.payload.client_id);
        clearEmoticonPacksForClient(event.payload.client_id);
        clearRoomPowerLevelTagsForClient(event.payload.client_id);
        useRoomPermissionsStore.getState().clearClient(event.payload.client_id);
        removeVerificationClient(event.payload.client_id);
        clearRoomJoinClient(event.payload.client_id);
        clearNotificationClient(event.payload.client_id);
        useSoundboardStore.getState().clearClient(event.payload.client_id);
        useSoundboardAudioPreferenceStore.getState().clearAccount(event.payload.client_id);
      }

      if (handleRoomJoinProgressEvent(event, { applyProgress: applyRoomJoinProgress })) {
        return;
      }

      if (handleVerificationEvent(event, { applyVerificationSession })) {
        return;
      }

      // Account switches reset projections synchronously, before React cleans up
      // this subscription. Never let the outgoing listener repopulate them.
      if (generation !== workspaceGeneration()
        || useClientStore.getState().activeClientId !== activeClientId) return;

      if (
        handleResyncEvent(event, {
          activeClientId,
          fetchRooms,
          fetchSpaces,
          hydrateNotifications,
          loadClientSyncStatus,
          refreshMyProfile,
          resyncOpenTimelines,
          invalidateEmoticonPacks: invalidateEmoticonPacksForClient,
          handleRoomPowerLevelTagsResync,
          resetRoomPermissions,
        })
      ) {
        return;
      }

      let eventClientId: string | null = null;
      if ("payload" in event && event.payload && typeof event.payload === "object") {
        if ("client_id" in event.payload && typeof event.payload.client_id === "string") {
          eventClientId = event.payload.client_id;
        } else if (
          "room" in event.payload
          && event.payload.room
          && typeof event.payload.room === "object"
          && "client_id" in event.payload.room
          && typeof event.payload.room.client_id === "string"
        ) {
          eventClientId = event.payload.room.client_id;
        } else if (
          "space" in event.payload
          && event.payload.space
          && typeof event.payload.space === "object"
          && "client_id" in event.payload.space
          && typeof event.payload.space.client_id === "string"
        ) {
          eventClientId = event.payload.space.client_id;
        } else if (
          "view" in event.payload
          && event.payload.view
          && typeof event.payload.view === "object"
          && "clientId" in event.payload.view
          && typeof event.payload.view.clientId === "string"
        ) {
          eventClientId = event.payload.view.clientId;
        }
      }

      if (eventClientId && eventClientId !== activeClientId) {
        return;
      }

      const scheduleEmoticonPacksRefresh = (changedRoomId: string | null) => {
        pendingEmoticonChangeRoomIdsRef.current.add(changedRoomId);
        if (emoticonsRefreshTimerRef.current !== null) {
          clearTimeout(emoticonsRefreshTimerRef.current);
        }
        emoticonsRefreshTimerRef.current = setTimeout(() => {
          emoticonsRefreshTimerRef.current = null;
          const changedRoomIds = Array.from(pendingEmoticonChangeRoomIdsRef.current);
          pendingEmoticonChangeRoomIdsRef.current.clear();
          if (generation !== workspaceGeneration()
            || useClientStore.getState().activeClientId !== activeClientId
            || !activeClientId) {
            return;
          }
          const spaceState = useSpaceStore.getState();
          for (const roomId of changedRoomIds) {
            if (roomId === null) {
              invalidateEmoticonsForChange(activeClientId, null);
              continue;
            }
            const spaceFilter = spaceState.roomFilters.find(
              (entry) => entry.client_id === activeClientId && entry.space_id === roomId,
            );
            if (spaceFilter) {
              invalidateEmoticonsForChange(activeClientId, roomId, new Set(spaceFilter.room_ids));
              continue;
            }
            const isKnownSpace = spaceState.spaces.some(
              (entry) => entry.client_id === activeClientId && entry.space_id === roomId,
            );
            if (isKnownSpace) {
              invalidateSpaceEmoticons(activeClientId, roomId);
            }
            invalidateEmoticonsForChange(activeClientId, roomId);
          }
          bumpEmoticonPacksRevision();
        }, EMOTICONS_REFRESH_DEBOUNCE_MS);
      };

      const maybeRunRepairWorker = (clientId: string) => {
        if (!repairParticipationEnabled.value) return;
        const now = Date.now();
        const lastRun = lastRepairRunByClientRef.current[clientId] ?? 0;
        if (now - lastRun < 5_000) return;
        lastRepairRunByClientRef.current[clientId] = now;
        void runEmojiRepairWorker(clientId).catch(() => undefined);
      };
      switch (event.domain) {
        case "SyncCompleted":
          maybeRunRepairWorker(event.payload.client_id);
          for (const room of useRoomStore.getState().rooms) {
            if (
              room.client_id !== event.payload.client_id ||
              room.membership !== "Joined" ||
              room.room_type !== "Default" ||
              !room.is_direct
            ) {
              continue;
            }
            void refreshDirectRoomCall(room.client_id, room.room_id);
          }
          break;
        case "RoomUpdated":
        case "RoomAdded":
          maybeRunRepairWorker(event.payload.client_id);
          void refreshDirectRoomCall(event.payload.client_id, event.payload.room_id);
          break;
        case "RoomVoiceParticipantsChanged":
          void refreshDirectRoomCall(event.payload.client_id, event.payload.room_id, {
            fromMembershipChange: true,
          });
          applyRoomVoiceParticipantsChanged(
            event.payload.client_id,
            event.payload.room_id,
          );
          break;
        case "RoomListEntryUpdated":
          maybeRunRepairWorker(event.payload.room.client_id);
          void refreshDirectRoomCall(event.payload.room.client_id, event.payload.room.room_id);
          break;
        case "RoomRemoved":
        case "RoomListEntryRemoved":
          clearRoomCall(event.payload.room_id);
          break;
        case "EmoticonsChanged":
          if (event.payload.client_id !== activeClientId) break;
          scheduleEmoticonPacksRefresh(event.payload.room_id);
          return;
        default:
          break;
      }

      if (
        handleRoomsEvent(event, {
          fetchRooms,
          fetchSpaces,
          upsertRoom,
          getRoom: (clientId, roomId) => useRoomStore.getState().rooms.find(
            room => room.client_id === clientId && room.room_id === roomId,
          ),
          removeRoom,
          hydrateNotifications,
          refreshMyProfile,
          applyRoomUnread,
          invalidateRoomPermissions,
          handleRoomPowerLevelTagsUpdated: handleRoomPowerLevelTagsRoomUpdated,
          invalidateRoomPowerLevelTags,
        })
      ) {
        return;
      }

      if (handleSpacesEvent(event, {
        fetchSpaces,
        upsertSpace,
        removeSpace,
        hydrateNotifications,
        invalidateRoomPermissions,
        invalidateSpaceEmoticons,
        applySpaceRailNotifications,
        applySpaceNotificationUpdateProgress,
      })) {
        return;
      }

      if (handleTimelineEvent(event, {
        applyDiffs,
        applyReadReceiptsUpdated,
        applyRoomReadMarkerUpdated,
        threadRootChanged,
        applyThreadDiffs,
        setPresence,
      })) {
        return;
      }

      if (handlePresenceEvent(event, { setTypingUsers, setPresence })) {
        return;
      }

      switch (event.domain) {
        case "VoipSessionEnded":
          clearNativeMediaRuntimeSession(event.payload.session_id);
          applySessionEnded(event.payload.session_id);
          break;
        case "VoipE2eeStatusChanged":
          void applyE2eeStatus(event.payload);
          break;
        case "VoipE2eeVerificationRequired":
          applyE2eeVerificationRequired(event.payload.session_id);
          break;
        case "VoipMediaSessionChanged":
          applyMediaSnapshot(event.payload);
          break;
        case "VoipExternalFocusConsentRequired":
          applyExternalFocusConsentRequired(event.payload);
          break;
        case "VoipScreenShareRuntimeChanged":
          applyScreenShareRuntime(event.payload);
          break;
        case "VoipActiveSpeakersChanged":
          applyActiveSpeakers(event.payload);
          break;
        case "VoipE2eeError":
          applyE2eeError(event.payload.session_id, event.payload.message);
          break;
        case "VoipSoundboardPlayed":
          useSoundboardStore
            .getState()
            .handleRemotePlayed(event.payload, getActiveVoiceSoundboardContext());
          break;
        case "VoipSoundboardStopped":
          useSoundboardStore
            .getState()
            .handleRemoteStopped(event.payload, getActiveVoiceSoundboardContext());
          break;
        case "RtcCallIncoming": {
          const p = event.payload;
          applyRtcCallIncoming(
            p.client_id,
            p.room_id,
            p.notification_event_id,
            p.caller_id,
            p.lifetime_ms,
            p.notification_kind,
            p.call_intent ?? null,
          );
          break;
        }
        case "RtcCallDeclined":
          applyVoiceRtcCallDeclined(event.payload.notification_event_id);
          applyRtcCallDeclined(event.payload.notification_event_id);
          break;

        default:
          break;
      }
    });

    return () => {
      if (emoticonsRefreshTimerRef.current !== null) {
        clearTimeout(emoticonsRefreshTimerRef.current);
        emoticonsRefreshTimerRef.current = null;
      }
      pendingEmoticonChangeRoomIdsRef.current.clear();
      unlisten();
    };
  }, [
    fetchRooms,
    upsertRoom,
    removeRoom,
    fetchSpaces,
    upsertSpace,
    removeSpace,
    hydrateNotifications,
    applyRoomUnread,
    applySpaceRailNotifications,
    applySpaceNotificationUpdateProgress,
    clearNotificationClient,
    invalidateRoomPermissions,
    resetRoomPermissions,
    applyIgnoredUsersChanged,
    refreshMyProfile,
    applySessionInvalidated,
    loadClientSyncStatus,
    applyClientSyncStatus,
    clearClientSyncStatus,
    applyDiffs,
    applyReadReceiptsUpdated,
    applyRoomReadMarkerUpdated,
    threadRootChanged,
    applyThreadDiffs,
    resyncOpenTimelines,
    setTypingUsers,
    applyVerificationSession,
    removeVerificationClient,
    applyRoomJoinProgress,
    clearRoomJoinClient,
    setPresence,
    applySessionEnded,
    applyE2eeStatus,
    applyMediaSnapshot,
    applyRoomVoiceParticipantsChanged,
    applyExternalFocusConsentRequired,
    applyScreenShareRuntime,
    applyActiveSpeakers,
    clearNativeMediaRuntimeSession,
    applyE2eeVerificationRequired,
    applyE2eeError,
    applyVoiceRtcCallDeclined,
    applyRtcCallIncoming,
    applyRtcCallDeclined,
    refreshDirectRoomCall,
    clearRoomCall,
    repairParticipationEnabled.value,
    activeClientId,
  ]);
}
