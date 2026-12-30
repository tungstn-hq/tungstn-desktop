// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Bell, BellOff, MessageCircle } from "lucide-react";
import type {
  ContextAction,
  ContextActionItem,
  ContextActionRadioGroup,
  ContextActionSubmenu,
} from "@/components/context-actions/context-action-types";
import { RoomType, type RoomSummary } from "@/core/types";
import { roomUnreadKey, useNotificationStore } from "@/stores/notification-store";
import { useRoomContextActions } from "./room-context-actions";

const mocks = vi.hoisted(() => ({
  markRoomAsRead: vi.fn(async () => {}),
  setRoomMarkedUnread: vi.fn(async () => {}),
  setRoomNotificationSetting: vi.fn(async () => {}),
  getPreference: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  markRoomAsRead: mocks.markRoomAsRead,
  setRoomMarkedUnread: mocks.setRoomMarkedUnread,
  setRoomNotificationSetting: mocks.setRoomNotificationSetting,
}));

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: mocks.getPreference,
}));

vi.mock("@/features/context-actions", async () => {
  const actual = await vi.importActual<typeof import("@/features/context-actions")>(
    "@/features/context-actions",
  );
  return {
    ...actual,
    useContextActionHost: () => ({
      canOpenRoomSettings: false,
      openInviteDialog: vi.fn(),
      openRoomSettings: vi.fn(),
      openLeaveRoomDialog: vi.fn(),
    }),
  };
});

function makeRoom(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "client-1",
    room_id: "!room:example.org",
    display_name: "General",
    avatar_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: null,
      successor_reason: null,
    },
    room_type: RoomType.Default,
    membership: "Joined",
    is_encrypted: false,
    is_direct: false,
    invite_sender_id: null,
    can_invite: false,
    unread_count: 0,
    highlight_count: 0,
    is_marked_unread: false,
    last_event_timestamp: 1,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 2,
    ...overrides,
  };
}

describe("useRoomContextActions read/unread controls", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    mocks.markRoomAsRead.mockReset().mockResolvedValue(undefined);
    mocks.setRoomMarkedUnread.mockReset().mockResolvedValue(undefined);
    mocks.setRoomNotificationSetting.mockReset().mockResolvedValue(undefined);
    mocks.getPreference.mockReset().mockResolvedValue(null);
    useNotificationStore.setState({ roomUnread: {} });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  async function renderActions(room: RoomSummary): Promise<ContextAction[]> {
    let captured: ContextAction[] = [];
    function Harness() {
      captured = useRoomContextActions(room);
      return null;
    }
    await act(async () => {
      root.render(<Harness />);
    });
    return captured;
  }

  it("shows Mark as Read for unread rooms and honors m.read vs m.read.private while bypassing mark_read", async () => {
    const room = makeRoom({ unread_count: 3 });

    // Public read receipts enabled (default / true), even if mark_read is false.
    mocks.getPreference.mockImplementation(async (key: string) => {
      if (key.endsWith(".privacy.mark_read")) return false;
      if (key.endsWith(".privacy.read_receipts")) return true;
      return null;
    });
    const actionsPublic = await renderActions(room);
    const markReadAction = actionsPublic.find((action) => action.id === "room.mark-as-read");
    expect(markReadAction?.kind).toBe("item");
    expect(actionsPublic.some((action) => action.id === "room.mark-as-unread")).toBe(false);

    if (markReadAction?.kind === "item") {
      await act(async () => {
        markReadAction.onSelect();
        await Promise.resolve();
      });
    }
    expect(mocks.markRoomAsRead).toHaveBeenCalledTimes(1);
    expect(mocks.markRoomAsRead).toHaveBeenCalledWith("client-1", "!room:example.org", "m.read");

    // Public read receipts disabled -> strictly m.read.private.
    mocks.getPreference.mockImplementation(async (key: string) => {
      if (key.endsWith(".privacy.read_receipts")) return false;
      return null;
    });
    if (markReadAction?.kind === "item") {
      await act(async () => {
        markReadAction.onSelect();
        await Promise.resolve();
      });
    }
    expect(mocks.markRoomAsRead).toHaveBeenCalledTimes(2);
    expect(mocks.markRoomAsRead).toHaveBeenLastCalledWith("client-1", "!room:example.org", "m.read.private");

    // Preference lookup error -> fails closed to m.read.private.
    mocks.getPreference.mockRejectedValueOnce(new Error("storage unavailable"));
    if (markReadAction?.kind === "item") {
      await act(async () => {
        markReadAction.onSelect();
        await Promise.resolve();
      });
    }
    expect(mocks.markRoomAsRead).toHaveBeenCalledTimes(3);
    expect(mocks.markRoomAsRead).toHaveBeenLastCalledWith("client-1", "!room:example.org", "m.read.private");
  });

  it("shows Mark as Read when room.is_marked_unread is true or notification store reports unread", async () => {
    const markedUnreadActions = await renderActions(makeRoom({ is_marked_unread: true }));
    expect(markedUnreadActions.some((action) => action.id === "room.mark-as-read")).toBe(true);

    await act(async () => {
      useNotificationStore.setState({
        roomUnread: {
          [roomUnreadKey("client-1", "!room:example.org")]: { unread: 0, highlights: 1 },
        },
      });
    });
    const highlightActions = await renderActions(makeRoom());
    expect(highlightActions.some((action) => action.id === "room.mark-as-read")).toBe(true);
  });

  it("shows Mark as Unread for read joined rooms and calls setRoomMarkedUnread(true)", async () => {
    const actions = await renderActions(makeRoom());
    const markUnreadAction = actions.find((action) => action.id === "room.mark-as-unread");
    expect(markUnreadAction?.kind).toBe("item");
    expect(actions.some((action) => action.id === "room.mark-as-read")).toBe(false);

    if (markUnreadAction?.kind === "item") {
      await act(async () => {
        markUnreadAction.onSelect();
        await Promise.resolve();
      });
    }
    expect(mocks.setRoomMarkedUnread).toHaveBeenCalledTimes(1);
    expect(mocks.setRoomMarkedUnread).toHaveBeenCalledWith("client-1", "!room:example.org", true);
  });

  it("omits Mark as Read / Mark as Unread and Notifications for invited rooms", async () => {
    const actions = await renderActions(makeRoom({ membership: "Invited", unread_count: 1 }));
    expect(actions.some((action) => action.id === "room.mark-as-read")).toBe(false);
    expect(actions.some((action) => action.id === "room.mark-as-unread")).toBe(false);
    expect(actions.some((action) => action.id === "room.notifications")).toBe(false);
  });

  it("renders the shared Notifications submenu for joined rooms with 1:1 mode parity", async () => {
    const notifyActions = await renderActions(makeRoom({ push_rule: "Notify" }));
    const notifySubmenu = notifyActions.find(
      (action): action is ContextActionSubmenu =>
        action.kind === "submenu" && action.id === "room.notifications",
    )!;
    expect(notifySubmenu).toBeDefined();
    expect(notifySubmenu.icon).toBe(Bell);
    const notifyRadio = notifySubmenu.items.find(
      (item): item is ContextActionRadioGroup => item.kind === "radio-group",
    )!;
    expect(notifyRadio.value).toBe("Notify");
    expect(notifyRadio.options.find((o) => o.value === "Notify")?.disabled).toBe(true);
    expect(notifyRadio.options.find((o) => o.value === "MentionsOnly")?.disabled).toBe(false);
    expect(notifyRadio.options.find((o) => o.value === "DontNotify")?.disabled).toBe(false);
    const defaultItem = notifySubmenu.items.find(
      (item): item is ContextActionItem =>
        item.kind === "item" && item.id === "room.notifications.default",
    )!;
    expect(defaultItem.disabled).toBe(false);

    await act(async () => {
      notifyRadio.onValueChange("MentionsOnly");
      await Promise.resolve();
    });
    expect(mocks.setRoomNotificationSetting).toHaveBeenCalledWith(
      "client-1",
      "!room:example.org",
      "MentionsOnly",
    );

    const mentionsActions = await renderActions(makeRoom({ push_rule: "MentionsOnly" }));
    const mentionsSubmenu = mentionsActions.find(
      (action): action is ContextActionSubmenu =>
        action.kind === "submenu" && action.id === "room.notifications",
    )!;
    expect(mentionsSubmenu.icon).toBe(MessageCircle);

    const mutedActions = await renderActions(makeRoom({ push_rule: "DontNotify" }));
    const mutedSubmenu = mutedActions.find(
      (action): action is ContextActionSubmenu =>
        action.kind === "submenu" && action.id === "room.notifications",
    )!;
    expect(mutedSubmenu.icon).toBe(BellOff);

    const mutedDefaultItem = mutedSubmenu.items.find(
      (item): item is ContextActionItem =>
        item.kind === "item" && item.id === "room.notifications.default",
    )!;
    await act(async () => {
      mutedDefaultItem.onSelect();
      await Promise.resolve();
    });
    expect(mocks.setRoomNotificationSetting).toHaveBeenLastCalledWith(
      "client-1",
      "!room:example.org",
      "Default",
    );
  });
});
