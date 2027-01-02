// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEvent } from "@/core/types";

const mocks = vi.hoisted(() => ({
  applyDiffs: vi.fn(),
  applyReadReceiptsUpdated: vi.fn(),
  clearTimelineReadReceiptsForClient: vi.fn(),
  onCoreEvent: vi.fn(),
  resyncOpenTimelines: vi.fn(),
  retryFailedMessagesForOpenTimelines: vi.fn(),
  runEmojiRepairWorker: vi.fn(),
  syncLocalMessageTimeoutsForOpenTimelines: vi.fn(),
}));

let coreEventHandler: ((event: AppEvent) => void) | null = null;

vi.mock("@/core/bridge/events", () => ({
  onCoreEvent: (callback: (event: AppEvent) => void) => {
    coreEventHandler = callback;
    mocks.onCoreEvent(callback);
    return () => {
      coreEventHandler = null;
    };
  },
}));

vi.mock("@/core/bridge/emoji", () => ({
  runEmojiRepairWorker: (clientId: string) => mocks.runEmojiRepairWorker(clientId),
}));

vi.mock("@/features/timeline/state/timeline-store-access", () => ({
  clearTimelineReadReceiptsForClient: (clientId: string) =>
    mocks.clearTimelineReadReceiptsForClient(clientId),
  useTimelineCoreEventActions: () => ({
    applyDiffs: mocks.applyDiffs,
    applyReadReceiptsUpdated: mocks.applyReadReceiptsUpdated,
    resyncOpenTimelines: mocks.resyncOpenTimelines,
    retryFailedMessagesForOpenTimelines: mocks.retryFailedMessagesForOpenTimelines,
    syncLocalMessageTimeoutsForOpenTimelines: mocks.syncLocalMessageTimeoutsForOpenTimelines,
  }),
}));

vi.mock("@/hooks/use-preference", () => ({
  preferenceKeys: new Proxy<Record<string, string | ((clientId: string) => string)>>(
    {},
    {
      get: (_target, key) =>
        key === "accountRepairParticipation"
          ? (clientId: string) => `accounts.${clientId}.emoji.repair_participation`
          : String(key),
    },
  ),
  usePreference: (_key: string, _fallback: unknown) => ({
    value: true,
    setValue: vi.fn(),
    isLoading: false,
  }),
}));

import * as roomBridge from "@/core/bridge/rooms";
import { useCoreEvents } from "./use-core-events";
import { useClientStore } from "@/stores/client-store";
import { useClientSyncStatusStore } from "@/stores/client-sync-status-store";
import { useIgnoredUsersStore } from "@/stores/ignored-users-store";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import {
  useNativeMediaRuntimeStore,
  useVoiceStore,
} from "@/features/voice";
import { useJoinOperationStore } from "@/features/navigation";
import {
  resetRoomPermissionsCache,
  roomPermissionsKey,
  useRoomPermissionsStore,
} from "@/features/permissions/room-permissions-store";
import {
  hasCachedRoomPowerLevelTagsMeta,
  resetRoomPowerLevelTagsCache,
  warmRoomPowerLevelTagsMeta,
} from "@/features/room-members";
import { useEmoticonPacksRevision } from "@/shared/emoticons";
import {
  resetEmoticonPacksCache,
  roomEmoticonKey,
  useEmoticonPacksStore,
} from "@/shared/emoticon-packs-store";
import {
  resetMediaDownloadStore,
  useMediaDownload,
  type MediaDownloadController,
} from "@/features/timeline/renderers/media/use-media-download";
import {
  getTextFilePreviewCacheStatsForTests,
  resetTextFilePreviews,
  useTextFilePreview,
} from "@/features/timeline/renderers/media/use-text-file-preview";
import * as mediaDownloadService from "@/features/timeline/renderers/media/media-download-service";
import * as mediaDownloadsPlatform from "@/core/platform/media-downloads";

function HookHost({ onRevision }: { onRevision?: (rev: number) => void }) {
  useCoreEvents();
  const revision = useEmoticonPacksRevision();
  onRevision?.(revision);
  return null;
}

describe("useCoreEvents product sync reactions", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T10:00:00.000Z"));
    coreEventHandler = null;
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.resyncOpenTimelines.mockResolvedValue(undefined);
    mocks.runEmojiRepairWorker.mockResolvedValue(undefined);

    useClientStore.setState({
      activeClientId: "client-1",
      refreshMyProfile: vi.fn(),
    });
    useIgnoredUsersStore.setState({ fetchIgnoredUsers: vi.fn() });
    useClientSyncStatusStore.setState({ loadClientSyncStatus: vi.fn() });
    useRoomStore.setState({ rooms: [] });
    useSpaceStore.setState({ spaces: [], roomFilters: [] });
    resetEmoticonPacksCache();
    resetRoomPermissionsCache();
    resetRoomPowerLevelTagsCache();
    resetTextFilePreviews();
    resetMediaDownloadStore();
    useNativeMediaRuntimeStore.setState({
      activeSessionId: null,
      activeSpeakers: null,
      screenShare: null,
    });
    useJoinOperationStore.getState().reset();

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    vi.useRealTimers();
  });

  it("runs the opt-in emoji repair worker without sweeping failed timeline items", async () => {
    await act(async () => { root.render(createElement(HookHost)); });
    expect(coreEventHandler).not.toBeNull();

    await act(async () => {
      coreEventHandler?.({
        domain: "SyncCompleted",
        payload: { client_id: "client-1" },
      });
      await Promise.resolve();
    });

    expect(mocks.runEmojiRepairWorker).toHaveBeenCalledTimes(1);
    expect(mocks.runEmojiRepairWorker).toHaveBeenLastCalledWith("client-1");
    expect(mocks.retryFailedMessagesForOpenTimelines).not.toHaveBeenCalled();
  });

  it("routes screen-share runtime events outside structural voice state", async () => {
    await act(async () => { root.render(createElement(HookHost)); });
    useNativeMediaRuntimeStore.getState().activateSession({
      session_id: "session-1",
      generation: 2,
      revision: 13,
      runtime: null,
      active_speakers: [],
    });

    await act(async () => {
      coreEventHandler?.({
        domain: "VoipScreenShareRuntimeChanged",
        payload: {
          session_id: "session-1",
          generation: 2,
          revision: 14,
          runtime: null,
        },
      });
    });

    expect(useNativeMediaRuntimeStore.getState().screenShare).toEqual({
      session_id: "session-1",
      generation: 2,
      revision: 14,
      runtime: null,
    });
  });

  it("routes active-speaker events outside structural voice state", async () => {
    await act(async () => { root.render(createElement(HookHost)); });
    const joinState = useVoiceStore.getState().joinState;
    useNativeMediaRuntimeStore.getState().activateSession({
      session_id: "session-1",
      generation: 2,
      revision: 13,
      runtime: null,
      active_speakers: [],
    });

    await act(async () => {
      coreEventHandler?.({
        domain: "VoipActiveSpeakersChanged",
        payload: {
          session_id: "session-1",
          generation: 2,
          revision: 14,
          active_speakers: ["alice"],
        },
      });
    });

    expect(useNativeMediaRuntimeStore.getState().activeSpeakers).toEqual({
      session_id: "session-1",
      generation: 2,
      revision: 14,
      active_speakers: ["alice"],
    });
    expect(useVoiceStore.getState().joinState).toBe(joinState);
  });

  it("forwards RoomJoinProgress events to useJoinOperationStore and clears jobs on ClientRemoved", async () => {
    await act(async () => { root.render(createElement(HookHost)); });

    useJoinOperationStore.setState({
      jobs: [{
        operationId: "op-1",
        clientId: "client-1",
        address: "#room:example.org",
        kind: "join",
        status: "running",
        phase: "resolving_address",
        startedAt: Date.now(),
        finishedAt: null,
        serverName: "example.org",
        roomId: null,
        displayName: "#room:example.org",
        avatarUrl: null,
        roomType: "Default",
        isDirect: false,
        preview: null,
        knockReason: null,
        origin: {
          clientId: "client-1",
          activeRoomId: "!origin:example.org",
          activeSpaceId: null,
          activeMetaSpace: null,
        },
        errorMessage: null,
        errorCategory: null,
      }],
    });

    await act(async () => {
      coreEventHandler?.({
        domain: "RoomJoinProgress",
        payload: {
          progress: {
            clientId: "client-1",
            operationId: "op-1",
            phase: "joining_server",
            roomId: "!room:example.org",
            serverName: "remote.example",
          },
        },
      });
    });

    expect(useJoinOperationStore.getState().jobs[0]).toMatchObject({
      phase: "joining_server",
      roomId: "!room:example.org",
      serverName: "remote.example",
    });

    await act(async () => {
      coreEventHandler?.({
        domain: "ClientRemoved",
        payload: { client_id: "client-1" },
      });
    });
    expect(useJoinOperationStore.getState().jobs).toHaveLength(0);
    expect(mocks.clearTimelineReadReceiptsForClient).toHaveBeenCalledWith("client-1");
  });

  it("routes TimelineReadReceiptsUpdated only for the active client without mutating timeline diffs", async () => {
    await act(async () => { root.render(createElement(HookHost)); });

    const updates = [{
      eventId: "$msg-1",
      receipts: {
        readers: [{ userId: "@bob:example.org", displayName: "Bob", timestampMs: 1_700_000_000_000 }],
        totalCount: 1,
      },
    }];

    await act(async () => {
      coreEventHandler?.({
        domain: "TimelineReadReceiptsUpdated",
        payload: {
          view: { clientId: "other-client", roomId: "!room:example.org", scope: { kind: "room" } },
          generation: 3,
          updates,
        },
      });
    });
    expect(mocks.applyReadReceiptsUpdated).not.toHaveBeenCalled();

    await act(async () => {
      coreEventHandler?.({
        domain: "TimelineReadReceiptsUpdated",
        payload: {
          view: { clientId: "client-1", roomId: "!room:example.org", scope: { kind: "room" } },
          generation: 3,
          updates,
        },
      });
    });

    expect(mocks.applyReadReceiptsUpdated).toHaveBeenCalledTimes(1);
    expect(mocks.applyReadReceiptsUpdated).toHaveBeenCalledWith(
      { clientId: "client-1", roomId: "!room:example.org", scope: { kind: "room" } },
      3,
      updates,
    );
    expect(mocks.applyDiffs).not.toHaveBeenCalled();
  });

  it("debounces EmoticonsChanged bursts into a single revision bump for the active client only", async () => {
    const revisions: number[] = [];
    const recordRevision = (rev: number) => {
      revisions.push(rev);
    };
    await act(async () => {
      root.render(createElement(HookHost, { onRevision: recordRevision }));
    });
    const initialRevision = revisions.at(-1) ?? 0;

    // Non-active client event should be ignored.
    await act(async () => {
      coreEventHandler?.({
        domain: "EmoticonsChanged",
        payload: { client_id: "other-client", room_id: "!room:example.org" },
      });
      vi.advanceTimersByTime(300);
    });
    expect(revisions.at(-1)).toBe(initialRevision);

    // Burst of 3 events for active client collapses into 1 bump at 250ms.
    await act(async () => {
      coreEventHandler?.({ domain: "EmoticonsChanged", payload: { client_id: "client-1", room_id: "!room:example.org" } });
      vi.advanceTimersByTime(100);
      coreEventHandler?.({ domain: "EmoticonsChanged", payload: { client_id: "client-1", room_id: "!space:example.org" } });
      vi.advanceTimersByTime(100);
      coreEventHandler?.({ domain: "EmoticonsChanged", payload: { client_id: "client-1", room_id: null } });
      vi.advanceTimersByTime(249);
    });
    expect(revisions.at(-1)).toBe(initialRevision);

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(revisions.at(-1)).toBe(initialRevision + 1);

    // Pending refresh is cancelled on unmount.
    await act(async () => {
      coreEventHandler?.({
        domain: "EmoticonsChanged",
        payload: { client_id: "client-1", room_id: "!room:example.org" },
      });
      root.unmount();
    });
    const revisionBeforeAdvance = revisions.at(-1);
    vi.advanceTimersByTime(300);
    expect(revisions.at(-1)).toBe(revisionBeforeAdvance);

    // Re-create root so afterEach unmount stays clean.
    root = createRoot(container);
  });

  it("wires EmoticonsChanged, SpaceChildrenChanged, and ResyncNeeded to keyed emoticon store invalidation", async () => {
    useSpaceStore.setState({
      spaces: [],
      roomFilters: [
        { client_id: "client-1", space_id: "!space:example.org", room_ids: ["!child:example.org"] },
      ],
    });
    useEmoticonPacksStore.setState({
      roomEntries: {
        [roomEmoticonKey("client-1", "!child:example.org")]: {
          clientId: "client-1",
          roomId: "!child:example.org",
          packs: [],
          parentSpaceIds: [],
          loaded: true,
          stale: false,
        },
        [roomEmoticonKey("client-1", "!outside:example.org")]: {
          clientId: "client-1",
          roomId: "!outside:example.org",
          packs: [],
          parentSpaceIds: [],
          loaded: true,
          stale: false,
        },
      },
      accountEntries: {
        "client-1": {
          clientId: "client-1",
          ownedPacks: [],
          globalPacks: [],
          subscribedRoomIds: [],
          loaded: true,
          stale: false,
        },
      },
    });

    await act(async () => { root.render(createElement(HookHost)); });

    // Space EmoticonsChanged invalidates child rooms via roomFilters while preserving unrelated rooms & account.
    await act(async () => {
      coreEventHandler?.({
        domain: "EmoticonsChanged",
        payload: { client_id: "client-1", room_id: "!space:example.org" },
      });
      vi.advanceTimersByTime(250);
    });
    expect(
      useEmoticonPacksStore.getState().roomEntries[roomEmoticonKey("client-1", "!child:example.org")],
    ).toBeUndefined();
    expect(
      useEmoticonPacksStore.getState().roomEntries[roomEmoticonKey("client-1", "!outside:example.org")],
    ).toBeDefined();
    expect(useEmoticonPacksStore.getState().accountEntries["client-1"]).toBeDefined();

    // SpaceChildrenChanged invalidates cached rooms for the client.
    await act(async () => {
      coreEventHandler?.({
        domain: "SpaceChildrenChanged",
        payload: { client_id: "client-1", space_id: "!space:example.org" },
      });
    });
    expect(
      useEmoticonPacksStore.getState().roomEntries[roomEmoticonKey("client-1", "!outside:example.org")],
    ).toBeUndefined();

    // ResyncNeeded invalidates account emoticon cache too.
    await act(async () => {
      coreEventHandler?.({
        domain: "ResyncNeeded",
        payload: { missed_events: 5 },
      });
    });
    expect(useEmoticonPacksStore.getState().accountEntries["client-1"]).toBeUndefined();
  });

  it("clears removed client's room permissions on ClientRemoved and routes RoomUpdated/ResyncNeeded to room power-level tags store", async () => {
    const permissions = {
      can_send_message: true,
      can_edit_name: false,
      can_edit_avatar: false,
      can_edit_topic: false,
      can_kick: false,
      can_ban: false,
      can_invite: false,
      can_change_roles: false,
      can_enable_e2ee: false,
      can_change_visibility: false,
      can_redact_others: false,
      can_edit_emoticons: false,
      can_edit_children: false,
      can_upgrade_room: false,
      can_join_voice: true,
    };

    useRoomPermissionsStore.setState({
      entries: {
        [roomPermissionsKey("client-1", "!room:example.org")]: { status: "ready", value: permissions },
        [roomPermissionsKey("client-2", "!room:example.org")]: { status: "ready", value: permissions },
      },
    });
    const powerLevelsSpy = vi.spyOn(roomBridge, "getRoomPowerLevels").mockResolvedValue({
      defaults: {
        users_default: 0,
        events_default: 0,
        state_default: 50,
        invite: 0,
        kick: 50,
        ban: 50,
        redact: 50,
        notifications_room: 50,
      },
      events: [],
      users: [],
      current_user_id: "@me:example.org",
      current_user_power_level: 100,
      creator_user_ids: [],
      current_user_is_creator: false,
      can_edit: true,
    });
    const tagsSpy = vi.spyOn(roomBridge, "getRoomPowerLevelTags").mockResolvedValue({
      source: "None",
      tags: [],
      can_edit: false,
    });

    try {
      await warmRoomPowerLevelTagsMeta("client-1", "!room-a:example.org");
      await warmRoomPowerLevelTagsMeta("client-1", "!room-b:example.org");
      expect(hasCachedRoomPowerLevelTagsMeta("client-1", "!room-a:example.org")).toBe(true);
      expect(hasCachedRoomPowerLevelTagsMeta("client-1", "!room-b:example.org")).toBe(true);

      await act(async () => { root.render(createElement(HookHost)); });

      // RoomUpdated invalidates only the affected inactive room in power-level tags store.
      await act(async () => {
        coreEventHandler?.({
          domain: "RoomUpdated",
          payload: { client_id: "client-1", room_id: "!room-a:example.org" },
        });
      });
      expect(hasCachedRoomPowerLevelTagsMeta("client-1", "!room-a:example.org")).toBe(false);
      expect(hasCachedRoomPowerLevelTagsMeta("client-1", "!room-b:example.org")).toBe(true);

      // ResyncNeeded invalidates remaining inactive entries in power-level tags store.
      await act(async () => {
        coreEventHandler?.({
          domain: "ResyncNeeded",
          payload: { missed_events: 2 },
        });
      });
      expect(hasCachedRoomPowerLevelTagsMeta("client-1", "!room-b:example.org")).toBe(false);
    } finally {
      powerLevelsSpy.mockRestore();
      tagsSpy.mockRestore();
    }

    // Repopulate permissions for both clients and emit ClientRemoved for client-1.
    useRoomPermissionsStore.setState({
      entries: {
        [roomPermissionsKey("client-1", "!room:example.org")]: { status: "ready", value: permissions },
        [roomPermissionsKey("client-2", "!room:example.org")]: { status: "ready", value: permissions },
      },
    });

    await act(async () => {
      coreEventHandler?.({
        domain: "ClientRemoved",
        payload: { client_id: "client-1" },
      });
    });

    expect(
      useRoomPermissionsStore.getState().entries[roomPermissionsKey("client-1", "!room:example.org")],
    ).toBeUndefined();
    expect(
      useRoomPermissionsStore.getState().entries[roomPermissionsKey("client-2", "!room:example.org")],
    ).toEqual({ status: "ready", value: permissions });
  });

  it("clears removed client's text file previews and media downloads on ClientRemoved without affecting other clients or detaching IPC listeners", async () => {
    vi.useRealTimers();

    const progressListeners = new Set<(event: mediaDownloadsPlatform.MediaDownloadProgressEvent) => void>();
    const finishedListeners = new Set<(event: mediaDownloadsPlatform.MediaDownloadFinishedEvent) => void>();

    const onProgressSpy = vi
      .spyOn(mediaDownloadsPlatform, "onMediaDownloadProgress")
      .mockImplementation((cb) => {
        progressListeners.add(cb);
        return () => progressListeners.delete(cb);
      });
    const onFinishedSpy = vi
      .spyOn(mediaDownloadsPlatform, "onMediaDownloadFinished")
      .mockImplementation((cb) => {
        finishedListeners.add(cb);
        return () => finishedListeners.delete(cb);
      });
    const getStatusSpy = vi
      .spyOn(mediaDownloadsPlatform, "getMediaDownloadStatus")
      .mockResolvedValue({
        downloaded: false,
        downloadedAt: null,
        filename: null,
        localUrl: null,
        size: null,
      });
    const listActiveSpy = vi
      .spyOn(mediaDownloadsPlatform, "listActiveMediaDownloads")
      .mockResolvedValue([]);
    const listResumableSpy = vi
      .spyOn(mediaDownloadsPlatform, "listResumableMediaDownloads")
      .mockResolvedValue([]);
    const fetchBytesSpy = vi
      .spyOn(mediaDownloadService, "fetchPlayableMediaBytes")
      .mockImplementation(async ({ clientId }) => ({
        bytes: new TextEncoder().encode(`preview-for-${clientId}`).buffer,
        mimeType: "text/plain",
      }));

    let c1Download!: MediaDownloadController;
    let c2Download!: MediaDownloadController;

    function MediaAndEventsHost() {
      useCoreEvents();
      c1Download = useMediaDownload({
        clientId: "client-1",
        filename: "one.txt",
        size: 32,
        url: "mxc://example.org/one",
      });
      c2Download = useMediaDownload({
        clientId: "client-2",
        filename: "two.txt",
        size: 32,
        url: "mxc://example.org/two",
      });
      useTextFilePreview({
        clientId: "client-1",
        enabled: true,
        download: c1Download,
        size: 32,
        url: "mxc://example.org/one",
      });
      useTextFilePreview({
        clientId: "client-2",
        enabled: true,
        download: c2Download,
        size: 32,
        url: "mxc://example.org/two",
      });
      return null;
    }

    try {
      await act(async () => {
        root.render(createElement(MediaAndEventsHost));
      });
      await vi.waitFor(async () => {
        await act(async () => {
          await Promise.resolve();
        });
        expect(c1Download.mediaKey).not.toBeNull();
        expect(c2Download.mediaKey).not.toBeNull();
        expect(c1Download.statusReady).toBe(true);
        expect(c2Download.statusReady).toBe(true);
        expect(getTextFilePreviewCacheStatsForTests().entries).toBe(2);
      });

      const key1 = c1Download.mediaKey!;
      const key2 = c2Download.mediaKey!;

      await act(async () => {
        for (const listener of progressListeners) {
          listener({
            bytesReceived: 16,
            downloadId: "dl-1",
            mediaKey: key1,
            phase: "downloading",
            totalBytes: 32,
          });
          listener({
            bytesReceived: 16,
            downloadId: "dl-2",
            mediaKey: key2,
            phase: "downloading",
            totalBytes: 32,
          });
        }
      });

      expect(c1Download.downloadState).toBe("downloading");
      expect(c2Download.downloadState).toBe("downloading");
      expect(progressListeners.size).toBe(1);
      expect(finishedListeners.size).toBe(1);

      // Emit ClientRemoved for client-1.
      await act(async () => {
        coreEventHandler?.({
          domain: "ClientRemoved",
          payload: { client_id: "client-1" },
        });
      });

      expect(getTextFilePreviewCacheStatsForTests().entries).toBe(1);
      expect(c1Download.downloadState).toBe("idle");
      expect(c2Download.downloadState).toBe("downloading");
      expect(progressListeners.size).toBe(1);
      expect(finishedListeners.size).toBe(1);

      // Preserved IPC listeners still deliver finished events for client-2.
      await act(async () => {
        for (const listener of finishedListeners) {
          listener({
            downloadId: "dl-2",
            filename: "two.txt",
            localUrl: "tungstn-media-download://local/two",
            mediaKey: key2,
            size: 32,
            state: "completed",
          });
        }
      });
      expect(c2Download.downloadState).toBe("completed");
    } finally {
      onProgressSpy.mockRestore();
      onFinishedSpy.mockRestore();
      getStatusSpy.mockRestore();
      listActiveSpy.mockRestore();
      listResumableSpy.mockRestore();
      fetchBytesSpy.mockRestore();
    }
  });
});
