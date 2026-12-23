import {
  app,
  ipcMain,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
  type NativeImage,
} from "electron";
import { formatMessageNotificationTitle } from "./notification-format";
import type { CoreCommandId } from "./core-command-ids";
import { registerAllowedIpcListener } from "./ipc-allowlist";
import { resolveNotificationAvatarIcon } from "./notification-avatar";
import { DeliveredNotificationLedger } from "./notification-ledger";
import {
  nativeNotificationsAreSupported,
  presentNativeNotification,
} from "./notification-presentation";
import type { IncomingCallNotification, NotificationMainContext, NotificationMainPolicy } from "./preload-api";

interface NotificationDeliveryItem {
  client_id: string;
  id: string;
  room_id: string;
  thread_root_id?: string | null;
  sender_name: string;
  room_name: string;
  body: string;
  sender_avatar_url: string | null;
  mentions_user: boolean;
  is_direct: boolean;
  is_call: boolean;
  timestamp: number;
}

interface NotificationMainServiceOptions {
  getMainWindow: () => BrowserWindow | null;
  isTrustedIpcSender: (event: IpcMainEvent | IpcMainInvokeEvent) => boolean;
  sidecarInvoke: (command: CoreCommandId, args: unknown) => Promise<unknown>;
}

const MAX_APP_BADGE_COUNT = 9999;
const INCOMING_CALL_AVATAR_TIMEOUT_MS = 750;

function isNotificationLevel(value: unknown): value is NotificationMainPolicy["level"] {
  return value === "all" || value === "mentions" || value === "mute";
}

function isNotificationDeliveryItem(
  value: unknown,
): value is NotificationDeliveryItem {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { client_id?: unknown }).client_id === "string" &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { room_id?: unknown }).room_id === "string" &&
    ((value as NotificationDeliveryItem).thread_root_id == null ||
      typeof (value as NotificationDeliveryItem).thread_root_id === "string") &&
    typeof (value as { sender_name?: unknown }).sender_name === "string" &&
    typeof (value as { room_name?: unknown }).room_name === "string" &&
    typeof (value as { body?: unknown }).body === "string" &&
    ((value as { sender_avatar_url?: unknown }).sender_avatar_url === null ||
      typeof (value as { sender_avatar_url?: unknown }).sender_avatar_url ===
        "string") &&
    typeof (value as { mentions_user?: unknown }).mentions_user === "boolean" &&
    typeof (value as { is_direct?: unknown }).is_direct === "boolean" &&
    typeof (value as { is_call?: unknown }).is_call === "boolean" &&
    typeof (value as { timestamp?: unknown }).timestamp === "number"
  );
}

function isIncomingCallNotificationPayload(
  value: unknown,
): value is IncomingCallNotification {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    (candidate.avatarUrl === null ||
      typeof candidate.avatarUrl === "string") &&
    typeof candidate.clientId === "string" &&
    typeof candidate.title === "string" &&
    typeof candidate.body === "string" &&
    typeof candidate.roomId === "string" &&
    (candidate.callerEventId === null ||
      typeof candidate.callerEventId === "string")
  );
}

function normalizeAppBadgeCount(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0) return null;
  return Math.min(Math.floor(value), MAX_APP_BADGE_COUNT);
}

function shouldShowDesktopNotification(
  payload: NotificationDeliveryItem,
  policy: NotificationMainPolicy,
  context: NotificationMainContext,
): boolean {
  if (context.activeClientId !== payload.client_id || policy.clientId !== payload.client_id) return false;
  if (!policy.desktopEnabled) return false;
  if (policy.level === "mute") return false;
  const visibleScope = context.activeThreadRootId === (payload.thread_root_id ?? null);
  if (context.activeRoomId === payload.room_id && context.windowFocused && visibleScope) return false;
  if (policy.level === "all") return true;
  return payload.is_direct || payload.mentions_user;
}

type PendingLedgerEvent =
  | { kind: "notification"; payload: NotificationDeliveryItem }
  | { kind: "forget"; clientId: string; roomId?: string }
  | { kind: "mark-read"; clientId: string; roomId: string; upToTimestamp: number | null };

export class NotificationMainService {
  private readonly getMainWindow: () => BrowserWindow | null;
  private readonly isTrustedIpcSender: (
    event: IpcMainEvent | IpcMainInvokeEvent,
  ) => boolean;
  private readonly sidecarInvoke: (
    command: CoreCommandId,
    args: unknown,
  ) => Promise<unknown>;
  private readonly ledger: DeliveredNotificationLedger;
  private readonly policy: NotificationMainPolicy = {
    clientId: null,
    desktopEnabled: false,
    showPreview: false,
    level: "all",
  };
  private readonly context: NotificationMainContext = {
    activeClientId: null,
    activeRoomId: null,
    activeThreadRootId: null,
    windowFocused: false,
  };
  private readonly pendingEvents: PendingLedgerEvent[] = [];
  private readonly reconciledClients = new Set<string>();
  private ledgerGeneration = 0;
  private notificationDisplayTail: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: NotificationMainServiceOptions) {
    this.getMainWindow = options.getMainWindow;
    this.isTrustedIpcSender = options.isTrustedIpcSender;
    this.sidecarInvoke = options.sidecarInvoke;
    this.ledger = new DeliveredNotificationLedger(this.sidecarInvoke);
  }

  forgetMentions(clientId: string, roomId?: string): void {
    if (roomId === undefined) {
      this.reconciledClients.delete(clientId);
    }
    if (!this.ledger.hydrated) {
      this.pendingEvents.push({ kind: "forget", clientId, roomId });
      return;
    }
    this.ledger.forget(clientId, roomId);
    this.publishMentions();
  }

  private markRoomMentionsRead(
    clientId: string,
    roomId: string,
    upToTimestamp: number | null = null,
  ): void {
    if (!this.ledger.hydrated) {
      this.pendingEvents.push({ kind: "mark-read", clientId, roomId, upToTimestamp });
      return;
    }
    if (
      this.ledger.markRoomMentionsRead(clientId, roomId, upToTimestamp)
      && this.context.activeClientId === clientId
    ) {
      this.publishMentions();
    }
  }

  private reconcileReadMentions(clientId: string): void {
    if (this.disposed || !this.ledger.hydrated || this.reconciledClients.has(clientId)) return;
    this.reconciledClients.add(clientId);
    const unreadBeforeQuery = this.ledger.mentions(clientId).filter((mention) => !mention.read);
    if (unreadBeforeQuery.length === 0) return;

    const maxTimestampByRoom = new Map<string, number>();
    for (const mention of unreadBeforeQuery) {
      const previous = maxTimestampByRoom.get(mention.roomId);
      if (previous === undefined || mention.timestamp > previous) {
        maxTimestampByRoom.set(mention.roomId, mention.timestamp);
      }
    }
    const generation = this.ledgerGeneration;

    void this.sidecarInvoke("get_notification_state", { clientId })
      .then((rawState) => {
        if (this.disposed || !this.ledger.hydrated || generation !== this.ledgerGeneration) return;
        const rooms = (rawState as { rooms?: unknown } | null)?.rooms;
        if (!Array.isArray(rooms)) return;
        let changed = false;
        for (const item of rooms) {
          if (typeof item !== "object" || item === null) continue;
          const room = item as {
            client_id?: unknown;
            room_id?: unknown;
            highlight_count?: unknown;
          };
          if (
            room.client_id === clientId
            && typeof room.room_id === "string"
            && room.highlight_count === 0
          ) {
            const upTo = maxTimestampByRoom.get(room.room_id);
            if (upTo !== undefined && this.ledger.markRoomMentionsRead(clientId, room.room_id, upTo)) {
              changed = true;
            }
          }
        }
        if (changed && this.context.activeClientId === clientId) {
          this.publishMentions();
        }
      })
      .catch(() => {
        if (generation === this.ledgerGeneration) {
          this.reconciledClients.delete(clientId);
        }
        // Best-effort reconciliation; live RoomListEntryUpdated events and renderer
        // highlight counts continue to keep read state accurate.
      });
  }

  private publishMentions(): void {
    const clientId = this.context.activeClientId;
    if (clientId && this.ledger.hydrated) {
      this.getMainWindow()?.webContents.send("inbox-mentions", clientId, this.ledger.mentions(clientId));
    }
  }

  handleCoreEvent(payload: unknown): void {
    if (typeof payload !== "object" || payload === null) return;
    const event = payload as {
      domain?: unknown;
      payload?: {
        client_id?: unknown;
        room_id?: unknown;
        soft_logout?: unknown;
        room?: unknown;
      };
    };
    if (typeof event.payload?.client_id === "string") {
      if (event.domain === "SessionInvalidated" && event.payload.soft_logout === true) {
        this.forgetMentions(event.payload.client_id);
      } else if (
        (event.domain === "RoomRemoved" || event.domain === "RoomListEntryRemoved")
        && typeof event.payload.room_id === "string"
      ) {
        this.forgetMentions(event.payload.client_id, event.payload.room_id);
      }
    }
    if (event.domain === "RoomListEntryUpdated") {
      const room = event.payload?.room as {
        client_id?: unknown;
        room_id?: unknown;
        highlight_count?: unknown;
        last_event_timestamp?: unknown;
      } | null | undefined;
      if (
        typeof room === "object"
        && room !== null
        && typeof room.client_id === "string"
        && typeof room.room_id === "string"
        && room.highlight_count === 0
      ) {
        const upToTimestamp =
          typeof room.last_event_timestamp === "number" && Number.isFinite(room.last_event_timestamp)
            ? room.last_event_timestamp
            : null;
        this.markRoomMentionsRead(room.client_id, room.room_id, upToTimestamp);
      }
    }
    if (
      event.domain === "Notification"
      && isNotificationDeliveryItem(event.payload)
    ) {
      this.handleNotificationEvent(event.payload);
    }
  }

  registerIpc(): void {
    registerAllowedIpcListener(
      (allowedChannel, listener) => {
        ipcMain.on(allowedChannel, listener);
      },
      "notification-main-policy",
      (event, rawPolicy: unknown) => {
        if (!this.isTrustedIpcSender(event)) return;
        this.updatePolicy(rawPolicy);
      },
    );

    registerAllowedIpcListener(
      (allowedChannel, listener) => {
        ipcMain.on(allowedChannel, listener);
      },
      "notification-main-context",
      (event, rawContext: unknown) => {
        if (!this.isTrustedIpcSender(event)) return;
        this.updateContext(rawContext);
      },
    );

    registerAllowedIpcListener(
      (allowedChannel, listener) => {
        ipcMain.on(allowedChannel, listener);
      },
      "app-badge-count",
      (event, rawCount: unknown) => {
        if (!this.isTrustedIpcSender(event)) return;
        const count = normalizeAppBadgeCount(rawCount);
        if (count === null) return;
        if (process.platform === "win32") return;
        app.setBadgeCount(count);
      },
    );

    registerAllowedIpcListener(
      (allowedChannel, listener) => {
        ipcMain.on(allowedChannel, listener);
      },
      "voice-incoming-call-notify",
      (event, rawPayload: unknown) => {
        if (!this.isTrustedIpcSender(event)) return;
        this.handleIncomingCallNotification(rawPayload);
      },
    );
  }

  async loadDeliveredNotificationLedger(): Promise<void> {
    const generation = ++this.ledgerGeneration;
    this.reconciledClients.clear();
    await this.ledger.load();
    if (this.disposed || generation !== this.ledgerGeneration) return;
    while (this.pendingEvents.length > 0) {
      const pending = this.pendingEvents.shift();
      if (!pending) continue;
      if (pending.kind === "forget") {
        this.forgetMentions(pending.clientId, pending.roomId);
      } else if (pending.kind === "mark-read") {
        this.markRoomMentionsRead(pending.clientId, pending.roomId, pending.upToTimestamp);
      } else {
        this.handleNotificationEvent(pending.payload);
      }
    }
    this.publishMentions();
    if (this.context.activeClientId) {
      this.reconcileReadMentions(this.context.activeClientId);
    }
  }

  async flush(): Promise<void> { await this.notificationDisplayTail; await this.ledger.flush(true); }

  dispose(): void {
    this.disposed = true;
    this.ledgerGeneration += 1;
    this.reconciledClients.clear();
    this.pendingEvents.length = 0;
    this.ledger.dispose();
  }

  private updatePolicy(rawPolicy: unknown): void {
    if (typeof rawPolicy !== "object" || rawPolicy === null) return;
    const desktopEnabled = (rawPolicy as { desktopEnabled?: unknown })
      .desktopEnabled;
    const level = (rawPolicy as { level?: unknown }).level;
    const { clientId, showPreview } = rawPolicy as Partial<NotificationMainPolicy>;
    if (!(clientId === null || typeof clientId === "string") || typeof showPreview !== "boolean" ||
        typeof desktopEnabled !== "boolean" || !isNotificationLevel(level))
      return;
    this.policy.clientId = clientId;
    this.policy.showPreview = showPreview;
    this.policy.desktopEnabled = desktopEnabled;
    this.policy.level = level;
  }

  private updateContext(rawContext: unknown): void {
    if (typeof rawContext !== "object" || rawContext === null) return;
    const activeClientId = (rawContext as { activeClientId?: unknown })
      .activeClientId;
    const activeRoomId = (rawContext as { activeRoomId?: unknown })
      .activeRoomId;
    const windowFocused = (rawContext as { windowFocused?: unknown })
      .windowFocused;
    if (
      !(activeClientId === null || typeof activeClientId === "string") ||
      !(activeRoomId === null || typeof activeRoomId === "string") ||
      typeof windowFocused !== "boolean"
    ) {
      return;
    }
    const { activeThreadRootId } = rawContext as Partial<NotificationMainContext>;
    if (!(activeThreadRootId === null || typeof activeThreadRootId === "string")) return;
    this.context.activeThreadRootId = activeThreadRootId;
    this.context.activeClientId = activeClientId;
    this.context.activeRoomId = activeRoomId;
    this.context.windowFocused = windowFocused;
    this.publishMentions();
    if (activeClientId) {
      this.reconcileReadMentions(activeClientId);
    }
  }

  private rememberDeliveredNotification(
    payload: NotificationDeliveryItem,
  ): boolean {
    return this.ledger.remember({
      id: payload.id,
      client_id: payload.client_id,
      room_id: payload.room_id,
      timestamp: payload.timestamp,
      ...(payload.mentions_user ? { mention: true } : {}),
    });
  }

  private handleNotificationEvent(payload: NotificationDeliveryItem): void {
    if (!this.ledger.hydrated) {
      this.pendingEvents.push({ kind: "notification", payload });
      return;
    }
    if (!this.rememberDeliveredNotification(payload)) return;
    const mainWindow = this.getMainWindow();
    if (!mainWindow) return;
    this.context.windowFocused = mainWindow.isFocused();
    if (this.context.activeClientId !== payload.client_id) return;
    if (payload.mentions_user) this.publishMentions();
    mainWindow.webContents.send("notification-delivered", payload);
    if (
      !shouldShowDesktopNotification(
        payload,
        this.policy,
        this.context,
      )
    )
      return;
    if (!nativeNotificationsAreSupported()) return;

    const avatarIcon = resolveNotificationAvatarIcon({
      avatarUrl: payload.sender_avatar_url,
      clientId: payload.client_id,
      sidecarInvoke: this.sidecarInvoke,
    });
    this.notificationDisplayTail = this.notificationDisplayTail
      .then(async () => {
        const icon = await avatarIcon;
        this.showMessageNotification(payload, icon);
      })
      .catch(() => {
        // Native notifications are best-effort and must not interrupt event
        // delivery or expose media request details through error logging.
      });
  }

  private showMessageNotification(
    payload: NotificationDeliveryItem,
    icon: NativeImage | null,
  ): void {
    if (this.disposed) return;
    const mainWindow = this.getMainWindow();
    if (!mainWindow) return;
    this.context.windowFocused = mainWindow.isFocused();
    if (!shouldShowDesktopNotification(payload, this.policy, this.context))
      return;

    presentNativeNotification({
      body: this.policy.showPreview ? payload.body : "",
      clientId: payload.client_id,
      closeAfterMs: 6000,
      eventId: payload.id,
      getMainWindow: this.getMainWindow,
      icon,
      isActiveClient: () =>
        this.context.activeClientId === payload.client_id,
      roomId: payload.room_id,
      title: formatMessageNotificationTitle(payload),
    });
  }

  private handleIncomingCallNotification(rawPayload: unknown): void {
    const mainWindow = this.getMainWindow();
    if (!mainWindow) return;
    if (!isIncomingCallNotificationPayload(rawPayload)) return;
    if (this.context.activeClientId !== rawPayload.clientId) return;

    const wasFocused = mainWindow.isFocused();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();

    if (wasFocused) return;
    if (!this.policy.desktopEnabled) return;
    if (!nativeNotificationsAreSupported()) return;

    const avatarIcon = resolveNotificationAvatarIcon({
      avatarUrl: rawPayload.avatarUrl,
      clientId: rawPayload.clientId,
      sidecarInvoke: this.sidecarInvoke,
      timeoutMs: INCOMING_CALL_AVATAR_TIMEOUT_MS,
    });
    this.notificationDisplayTail = this.notificationDisplayTail
      .then(async () => {
        const icon = await avatarIcon;
        this.showIncomingCallNotification(rawPayload, icon);
      })
      .catch(() => {
        // Incoming call surfacing remains best-effort when native
        // notification presentation is unavailable.
      });
  }

  private showIncomingCallNotification(
    payload: IncomingCallNotification,
    icon: NativeImage | null,
  ): void {
    if (
      this.disposed ||
      this.context.activeClientId !== payload.clientId ||
      !this.policy.desktopEnabled
    ) {
      return;
    }
    presentNativeNotification({
      body: payload.body,
      clientId: payload.clientId,
      closeAfterMs: 15_000,
      eventId: payload.callerEventId ?? "",
      getMainWindow: this.getMainWindow,
      icon,
      isActiveClient: () =>
        this.context.activeClientId === payload.clientId,
      roomId: payload.roomId,
      title: payload.title,
    });
  }
}
