import type { BrowserWindow } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ on: vi.fn(), present: vi.fn(), avatar: vi.fn() }));
vi.mock("electron", () => ({ ipcMain: { on: mocks.on }, app: { setBadgeCount: vi.fn() } }));
vi.mock("./notification-presentation", () => ({ nativeNotificationsAreSupported: () => true, presentNativeNotification: mocks.present }));
vi.mock("./notification-avatar", () => ({ resolveNotificationAvatarIcon: mocks.avatar }));
import { NotificationMainService } from "./notifications";

function setupService(options?: {
  focused?: boolean;
  trusted?: boolean;
  sidecarInvoke?: (command: string, args: unknown) => Promise<unknown>;
}) {
  let focused = options?.focused ?? true;
  let trusted = options?.trusted ?? true;
  const send = vi.fn();
  const sidecarInvoke = vi.fn(options?.sidecarInvoke ?? (async () => null));
  const window = { isFocused: () => focused, webContents: { send } } as unknown as BrowserWindow;
  const service = new NotificationMainService({
    getMainWindow: () => window,
    isTrustedIpcSender: () => trusted,
    sidecarInvoke,
  });
  service.registerIpc();
  const ipc = (channel: string, value: unknown) => {
    const listener = mocks.on.mock.calls.filter(([name]) => name === channel).at(-1)?.[1];
    if (!listener) throw new Error(`Missing listener for ${channel}`);
    listener({}, value);
  };
  const basePayload = {
    client_id: "c1",
    room_id: "!r1:example.org",
    sender_name: "Alice",
    room_name: "General",
    body: "hello",
    sender_avatar_url: null,
    mentions_user: false,
    is_direct: false,
    is_call: false,
    timestamp: 100,
  };
  return {
    service,
    send,
    sidecarInvoke,
    ipc,
    setFocused: (next: boolean) => { focused = next; },
    setTrusted: (next: boolean) => { trusted = next; },
    notify: (id: string, extra: Record<string, unknown> = {}) =>
      service.handleCoreEvent({ domain: "Notification", payload: { ...basePayload, id, ...extra } }),
  };
}

describe("desktop thread notifications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.avatar.mockResolvedValue(null);
  });

  it("delivers a hidden thread once, retains its mention through navigation and checks privacy when presenting", async () => {
    const send = vi.fn();
    const window = { isFocused: () => true, webContents: { send } } as unknown as BrowserWindow;
    const service = new NotificationMainService({ getMainWindow: () => window, isTrustedIpcSender: () => true, sidecarInvoke: vi.fn(async () => null) });
    const policy = { clientId: "reader", desktopEnabled: true, level: "all", showPreview: true };
    const context = { activeClientId: "reader", activeRoomId: "!room", activeThreadRootId: "$A", windowFocused: true };
    const mention = { client_id: "reader", room_id: "!room", id: "$event", thread_root_id: "$B" as string | null, sender_name: "Sender",
      room_name: "Room", body: "private body", sender_avatar_url: null, mentions_user: true, is_direct: false, is_call: false, timestamp: 8 };
    const notify = (payload: typeof mention) => service.handleCoreEvent({ domain: "Notification", payload });
    try {
      service.registerIpc();
      const ipc = (name: string, value: unknown) => mocks.on.mock.calls.find(([channel]) => channel === name)![1]({}, value);
      ipc("notification-main-policy", policy);
      ipc("notification-main-context", context);
      let finishAvatar!: (image: null) => void;
      mocks.avatar.mockReturnValue(new Promise<null>((resolve) => { finishAvatar = resolve; }));
      notify(mention);
      await service.loadDeliveredNotificationLedger();
      ipc("notification-main-policy", { ...policy, showPreview: false });
      finishAvatar(null);
      await vi.waitFor(() => expect(mocks.present).toHaveBeenCalledOnce());
      expect(mocks.present.mock.calls[0]![0]).toMatchObject({ body: "", clientId: "reader", roomId: "!room", eventId: "$event" });
      const expected = [{ clientId: "reader", roomId: "!room", eventId: "$event", timestamp: 8 }];
      expect(send).toHaveBeenCalledWith("inbox-mentions", "reader", expected);
      ipc("notification-main-context", { ...context, activeRoomId: null });
      ipc("notification-main-context", { ...context, activeThreadRootId: "$B" });
      for (const scope of [{ kind: "room" }, { kind: "thread", root_event_id: "$B" }]) {
        service.handleCoreEvent({ domain: "TimelineUpdate", payload: { scope, diffs: [], room_id: "!room", client_id: "reader" } });
      }
      notify(mention);
      expect(send.mock.calls.filter(([channel]) => channel === "inbox-mentions").at(-1)?.[2]).toEqual(expected);
      notify({ ...mention, id: "$visible" });
      ipc("notification-main-context", { ...context, activeThreadRootId: null });
      notify({ ...mention, id: "$main-visible", thread_root_id: null });
      expect(mocks.avatar).toHaveBeenCalledOnce();
      expect(mocks.present).toHaveBeenCalledOnce();
      notify({ ...mention, id: "$hidden-from-main", mentions_user: false });
      await vi.waitFor(() => expect(mocks.present).toHaveBeenCalledTimes(2));
      service.forgetMentions("reader", "!room");
      expect(send).toHaveBeenLastCalledWith("inbox-mentions", "reader", []);
    } finally { service.dispose(); }
  });

  it("suppresses only exact active scope match across main-timeline, omitted thread_root_id, legacy fields, focus, room, and mentions policy", async () => {
    const h = setupService();
    try {
      await h.service.loadDeliveredNotificationLedger();
      h.ipc("notification-main-policy", { clientId: "c1", desktopEnabled: true, level: "all", showPreview: true });

      // Focused on thread $A: matching thread is suppressed, other thread and main timeline (null or omitted) are delivered.
      h.ipc("notification-main-context", { activeClientId: "c1", activeRoomId: "!r1:example.org", activeThreadRootId: "$A", windowFocused: true });
      h.notify("$same-thread", { thread_root_id: "$A" });
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(0);

      h.notify("$other-thread", { thread_root_id: "$B" });
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(1);
      expect(mocks.present.mock.calls[0]?.[0]).toMatchObject({ eventId: "$other-thread" });

      h.notify("$main-null-from-thread", { thread_root_id: null });
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(2);
      expect(mocks.present.mock.calls[1]?.[0]).toMatchObject({ eventId: "$main-null-from-thread" });

      h.notify("$main-omitted-from-thread");
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(3);
      expect(mocks.present.mock.calls[2]?.[0]).toMatchObject({ eventId: "$main-omitted-from-thread" });

      // Focused on main timeline: both explicit null and omitted thread_root_id are suppressed; hidden threads deliver.
      h.ipc("notification-main-context", { activeClientId: "c1", activeRoomId: "!r1:example.org", activeThreadRootId: null, windowFocused: true });
      h.notify("$main-null-suppressed", { thread_root_id: null });
      h.notify("$main-omitted-suppressed");
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(3);

      h.notify("$thread-from-main", { thread_root_id: "$A" });
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(4);

      // Extra legacy threadReaderEnabled: false must not suppress hidden threads.
      h.ipc("notification-main-context", {
        activeClientId: "c1",
        activeRoomId: "!r1:example.org",
        activeThreadRootId: null,
        threadReaderEnabled: false,
        windowFocused: true,
      });
      h.notify("$thread-with-legacy-flag-field", { thread_root_id: "$C" });
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(5);

      // Unfocused window delivers even matching scope.
      h.setFocused(false);
      h.notify("$main-unfocused", { thread_root_id: null });
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(6);

      // Different room focused delivers matching thread root.
      h.setFocused(true);
      h.ipc("notification-main-context", { activeClientId: "c1", activeRoomId: "!other:example.org", activeThreadRootId: "$A", windowFocused: true });
      h.notify("$other-room-thread", { thread_root_id: "$A" });
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(7);

      // Mentions-only delivers mentions in hidden threads while suppressing non-mentions and active-thread mentions.
      h.ipc("notification-main-policy", { clientId: "c1", desktopEnabled: true, level: "mentions", showPreview: true });
      h.ipc("notification-main-context", { activeClientId: "c1", activeRoomId: "!r1:example.org", activeThreadRootId: "$A", windowFocused: true });
      h.notify("$hidden-non-mention", { thread_root_id: "$B", mentions_user: false });
      h.notify("$visible-mention", { thread_root_id: "$A", mentions_user: true });
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(7);
      h.notify("$hidden-mention", { thread_root_id: "$B", mentions_user: true });
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(8);
    } finally {
      h.service.dispose();
    }
  });

  it("ignores malformed or untrusted notification-main-context IPC payloads and malformed core thread_root_id values", async () => {
    const h = setupService();
    try {
      await h.service.loadDeliveredNotificationLedger();
      h.ipc("notification-main-policy", { clientId: "c1", desktopEnabled: true, level: "all", showPreview: true });
      h.ipc("notification-main-context", { activeClientId: "c1", activeRoomId: "!r1:example.org", activeThreadRootId: "$A", windowFocused: true });

      const invalidContexts: unknown[] = [
        null,
        undefined,
        "bad",
        42,
        true,
        [],
        {},
        { activeClientId: "c1", activeRoomId: "!r1:example.org", windowFocused: true },
        { activeClientId: "c1", activeRoomId: "!r1:example.org", activeThreadRootId: undefined, windowFocused: true },
        { activeClientId: "c1", activeRoomId: "!r1:example.org", activeThreadRootId: 123, windowFocused: true },
        { activeClientId: "c1", activeRoomId: "!r1:example.org", activeThreadRootId: false, windowFocused: true },
        { activeClientId: "c1", activeRoomId: "!r1:example.org", activeThreadRootId: {}, windowFocused: true },
        { activeClientId: 123, activeRoomId: "!r1:example.org", activeThreadRootId: null, windowFocused: true },
        { activeClientId: "c1", activeRoomId: false, activeThreadRootId: null, windowFocused: true },
        { activeClientId: "c1", activeRoomId: "!r1:example.org", activeThreadRootId: null, windowFocused: "true" },
      ];
      for (const bad of invalidContexts) {
        expect(() => h.ipc("notification-main-context", bad)).not.toThrow();
      }

      // Untrusted sender must not mutate the existing context.
      h.setTrusted(false);
      h.ipc("notification-main-context", { activeClientId: "c1", activeRoomId: "!other:example.org", activeThreadRootId: null, windowFocused: false });
      h.setTrusted(true);

      h.notify("$still-suppressed", { thread_root_id: "$A" });
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(0);

      expect(() => h.notify("$bad-root-num", { thread_root_id: 99 })).not.toThrow();
      expect(() => h.notify("$bad-root-obj", { thread_root_id: { id: "$B" } })).not.toThrow();
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(0);

      h.notify("$still-delivered", { thread_root_id: "$B" });
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(1);
    } finally {
      h.service.dispose();
    }
  });

  it("latches read state on RoomListEntryUpdated without breaking dedupe or resurrecting read mentions", async () => {
    const h = setupService({ focused: false });
    try {
      await h.service.loadDeliveredNotificationLedger();
      h.ipc("notification-main-policy", { clientId: "c1", desktopEnabled: true, level: "all", showPreview: true });
      h.ipc("notification-main-context", { activeClientId: "c1", activeRoomId: null, activeThreadRootId: null, windowFocused: false });

      h.notify("$monday", { mentions_user: true, timestamp: 100 });
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(1);
      expect(h.send.mock.calls.filter(([channel]) => channel === "inbox-mentions").at(-1)).toEqual([
        "inbox-mentions",
        "c1",
        [{ clientId: "c1", roomId: "!r1:example.org", eventId: "$monday", timestamp: 100 }],
      ]);

      const mentionPublishesBefore = h.send.mock.calls.filter(([channel]) => channel === "inbox-mentions").length;
      h.service.handleCoreEvent({
        domain: "RoomListEntryUpdated",
        payload: {
          room: {
            client_id: "c1",
            room_id: "!r1:example.org",
            highlight_count: 0,
            last_event_timestamp: 100,
          },
        },
      });
      expect(h.send.mock.calls.filter(([channel]) => channel === "inbox-mentions")).toHaveLength(mentionPublishesBefore + 1);
      expect(h.send.mock.calls.filter(([channel]) => channel === "inbox-mentions").at(-1)).toEqual([
        "inbox-mentions",
        "c1",
        [{ clientId: "c1", roomId: "!r1:example.org", eventId: "$monday", timestamp: 100, read: true }],
      ]);

      // Repeating highlight_count: 0 causes no extra IPC churn.
      h.service.handleCoreEvent({
        domain: "RoomListEntryUpdated",
        payload: {
          room: {
            client_id: "c1",
            room_id: "!r1:example.org",
            highlight_count: 0,
            last_event_timestamp: 100,
          },
        },
      });
      expect(h.send.mock.calls.filter(([channel]) => channel === "inbox-mentions")).toHaveLength(mentionPublishesBefore + 1);

      // Re-delivering the already-read mention is still deduped.
      h.notify("$monday", { mentions_user: true, timestamp: 100 });
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(1);

      // When a new Tuesday mention arrives, Monday stays read: true (no zombie resurrection).
      h.notify("$tuesday", { mentions_user: true, timestamp: 200 });
      await h.service.flush();
      expect(mocks.present).toHaveBeenCalledTimes(2);
      expect(h.send.mock.calls.filter(([channel]) => channel === "inbox-mentions").at(-1)?.[2]).toEqual([
        { clientId: "c1", roomId: "!r1:example.org", eventId: "$monday", timestamp: 100, read: true },
        { clientId: "c1", roomId: "!r1:example.org", eventId: "$tuesday", timestamp: 200 },
      ]);
    } finally {
      h.service.dispose();
    }
  });

  it("ignores stale RoomListEntryUpdated timestamps so newer live mentions stay unread", async () => {
    const h = setupService();
    try {
      await h.service.loadDeliveredNotificationLedger();
      h.ipc("notification-main-context", { activeClientId: "c1", activeRoomId: null, activeThreadRootId: null, windowFocused: true });

      h.notify("$newer", { mentions_user: true, timestamp: 200 });
      const publishesBefore = h.send.mock.calls.filter(([channel]) => channel === "inbox-mentions").length;

      // Stale earlier-sync update must NOT mark the timestamp-200 mention read.
      h.service.handleCoreEvent({
        domain: "RoomListEntryUpdated",
        payload: {
          room: {
            client_id: "c1",
            room_id: "!r1:example.org",
            highlight_count: 0,
            last_event_timestamp: 100,
          },
        },
      });
      expect(h.send.mock.calls.filter(([channel]) => channel === "inbox-mentions")).toHaveLength(publishesBefore);
      expect(h.send.mock.calls.filter(([channel]) => channel === "inbox-mentions").at(-1)?.[2]).toEqual([
        { clientId: "c1", roomId: "!r1:example.org", eventId: "$newer", timestamp: 200 },
      ]);

      // Update with timestamp >= 200 (or null) marks it read.
      h.service.handleCoreEvent({
        domain: "RoomListEntryUpdated",
        payload: {
          room: {
            client_id: "c1",
            room_id: "!r1:example.org",
            highlight_count: 0,
            last_event_timestamp: 200,
          },
        },
      });
      expect(h.send.mock.calls.filter(([channel]) => channel === "inbox-mentions").at(-1)?.[2]).toEqual([
        { clientId: "c1", roomId: "!r1:example.org", eventId: "$newer", timestamp: 200, read: true },
      ]);
    } finally {
      h.service.dispose();
    }
  });

  it("reconciles persisted unread mentions against get_notification_state on startup and account switch", async () => {
    const persisted = JSON.stringify([
      { id: "$read-offline", client_id: "c1", room_id: "!r1:example.org", timestamp: 100, mention: true },
      { id: "$still-unread", client_id: "c1", room_id: "!r2:example.org", timestamp: 110, mention: true },
      { id: "$c2-read", client_id: "c2", room_id: "!r3:example.org", timestamp: 120, mention: true },
    ]);
    let resolveC1State!: (value: unknown) => void;
    const c1StatePromise = new Promise((resolve) => { resolveC1State = resolve; });
    const h = setupService({
      sidecarInvoke: async (command, args) => {
        if (command === "get_preference") return persisted;
        if (command === "get_notification_state") {
          const { clientId } = args as { clientId: string };
          if (clientId === "c1") return c1StatePromise;
          return {
            rooms: [{ client_id: "c2", room_id: "!r3:example.org", highlight_count: 0 }],
            spaces: [],
          };
        }
        return null;
      },
    });
    try {
      h.ipc("notification-main-context", { activeClientId: "c1", activeRoomId: null, activeThreadRootId: null, windowFocused: true });
      await h.service.loadDeliveredNotificationLedger();
      expect(h.sidecarInvoke).toHaveBeenCalledWith("get_notification_state", { clientId: "c1" });

      // A newer live mention arriving while get_notification_state is in-flight stays unread.
      h.notify("$live-during-reconcile", { mentions_user: true, timestamp: 300 });
      resolveC1State({
        rooms: [
          { client_id: "c1", room_id: "!r1:example.org", highlight_count: 0 },
          { client_id: "c1", room_id: "!r2:example.org", highlight_count: 1 },
        ],
        spaces: [],
      });

      await vi.waitFor(() => {
        expect(h.send.mock.calls.filter(([channel]) => channel === "inbox-mentions").at(-1)?.[2]).toEqual([
          { clientId: "c1", roomId: "!r1:example.org", eventId: "$read-offline", timestamp: 100, read: true },
          { clientId: "c1", roomId: "!r2:example.org", eventId: "$still-unread", timestamp: 110 },
          { clientId: "c1", roomId: "!r1:example.org", eventId: "$live-during-reconcile", timestamp: 300 },
        ]);
      });

      // Switching to c2 reconciles c2 once.
      h.ipc("notification-main-context", { activeClientId: "c2", activeRoomId: null, activeThreadRootId: null, windowFocused: true });
      await vi.waitFor(() => {
        expect(h.send.mock.calls.filter(([channel]) => channel === "inbox-mentions").at(-1)?.[2]).toEqual([
          { clientId: "c2", roomId: "!r3:example.org", eventId: "$c2-read", timestamp: 120, read: true },
        ]);
      });

      // Switching back to c1 does not re-query get_notification_state.
      const stateCalls = h.sidecarInvoke.mock.calls.filter(([cmd]) => cmd === "get_notification_state").length;
      h.ipc("notification-main-context", { activeClientId: "c1", activeRoomId: null, activeThreadRootId: null, windowFocused: true });
      expect(h.sidecarInvoke.mock.calls.filter(([cmd]) => cmd === "get_notification_state")).toHaveLength(stateCalls);
    } finally {
      h.service.dispose();
    }
  });

  it("skips get_notification_state when there are no unread mentions and swallows reconciliation errors", async () => {
    const h = setupService({
      sidecarInvoke: async (command) => {
        if (command === "get_preference") {
          return JSON.stringify([
            { id: "$already-read", client_id: "c1", room_id: "!r1:example.org", timestamp: 50, mention: true, mention_read: true },
            { id: "$c2-unread", client_id: "c2", room_id: "!r2:example.org", timestamp: 60, mention: true },
          ]);
        }
        if (command === "get_notification_state") {
          throw new Error("offline");
        }
        return null;
      },
    });
    try {
      h.ipc("notification-main-context", { activeClientId: "c1", activeRoomId: null, activeThreadRootId: null, windowFocused: true });
      await h.service.loadDeliveredNotificationLedger();
      expect(h.sidecarInvoke).not.toHaveBeenCalledWith("get_notification_state", expect.anything());

      // c2 has an unread mention; get_notification_state rejects and is swallowed cleanly.
      h.ipc("notification-main-context", { activeClientId: "c2", activeRoomId: null, activeThreadRootId: null, windowFocused: true });
      await vi.waitFor(() => {
        expect(h.sidecarInvoke).toHaveBeenCalledWith("get_notification_state", { clientId: "c2" });
      });
    } finally {
      h.service.dispose();
    }
  });

  it("forgets room mentions on RoomListEntryRemoved and replays queued pre-hydration read updates", async () => {
    const h = setupService();
    try {
      h.ipc("notification-main-context", { activeClientId: "c1", activeRoomId: null, activeThreadRootId: null, windowFocused: true });
      // Queue notification and RoomListEntryUpdated before hydration completes.
      h.notify("$queued", { mentions_user: true, timestamp: 100 });
      h.service.handleCoreEvent({
        domain: "RoomListEntryUpdated",
        payload: {
          room: {
            client_id: "c1",
            room_id: "!r1:example.org",
            highlight_count: 0,
            last_event_timestamp: 100,
          },
        },
      });
      await h.service.loadDeliveredNotificationLedger();
      expect(h.send.mock.calls.filter(([channel]) => channel === "inbox-mentions").at(-1)?.[2]).toEqual([
        { clientId: "c1", roomId: "!r1:example.org", eventId: "$queued", timestamp: 100, read: true },
      ]);

      h.service.handleCoreEvent({
        domain: "RoomListEntryRemoved",
        payload: { client_id: "c1", room_id: "!r1:example.org" },
      });
      expect(h.send).toHaveBeenLastCalledWith("inbox-mentions", "c1", []);
    } finally {
      h.service.dispose();
    }
  });
});
