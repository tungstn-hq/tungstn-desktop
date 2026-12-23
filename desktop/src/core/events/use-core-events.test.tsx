// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppEvent } from "@/core/types";

const mocks = vi.hoisted(() => ({
  applyDiffs: vi.fn(),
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
  useTimelineCoreEventActions: () => ({
    applyDiffs: mocks.applyDiffs,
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

import { useCoreEvents } from "./use-core-events";
import { useClientStore } from "@/stores/client-store";
import { useClientSyncStatusStore } from "@/stores/client-sync-status-store";
import { useIgnoredUsersStore } from "@/stores/ignored-users-store";
import { useRoomStore } from "@/stores/room-store";
import {
  useNativeMediaRuntimeStore,
  useVoiceStore,
} from "@/features/voice";

function HookHost() {
  useCoreEvents();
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
    useNativeMediaRuntimeStore.setState({
      activeSessionId: null,
      activeSpeakers: null,
      screenShare: null,
    });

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
});
