// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Bell, BellOff, MessageCircle } from "lucide-react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ContextAction,
  ContextActionItem,
  ContextActionLabel,
  ContextActionRadioGroup,
  ContextActionSubmenu,
} from "@/components/context-actions/context-action-types";
import type { SpaceNotificationState, SpaceSummary } from "@/core/types";
import { spaceUnreadKey, useNotificationStore } from "@/stores/notification-store";
import { useSpaceContextActions } from "./space-context-actions";

const mocks = vi.hoisted(() => ({
  setSpaceNotificationSetting: vi.fn(async () => null),
}));

vi.mock("@/features/context-actions", async () => {
  const actual = await vi.importActual<typeof import("@/features/context-actions")>(
    "@/features/context-actions",
  );
  return {
    ...actual,
    useContextActionHost: () => ({
      canAddToSpace: true,
      canOpenSpaceSettings: true,
      openAddToSpace: vi.fn(),
      openInviteDialog: vi.fn(),
      openSpaceSettings: vi.fn(),
      openLeaveSpaceDialog: vi.fn(),
    }),
  };
});

vi.mock("@/features/permissions", () => ({
  useRoomPermissions: () => ({ status: "ready", value: { can_invite: false } }),
}));

function makeSpace(overrides: Partial<SpaceSummary> = {}): SpaceSummary {
  return {
    client_id: "client-1",
    space_id: "!space:example.org",
    display_name: "Engineering",
    order: null,
    avatar_url: null,
    banner_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: null,
      successor_reason: null,
    },
    membership: "Joined",
    ...overrides,
  };
}

function makeNotificationState(
  overrides: Partial<SpaceNotificationState> = {},
): SpaceNotificationState {
  return {
    client_id: "client-1",
    space_id: "!space:example.org",
    unread_count: 0,
    notification_count: 0,
    highlight_count: 0,
    joined_room_count: 4,
    notification_mode: "AllMessages",
    all_default: false,
    ...overrides,
  };
}

describe("useSpaceContextActions notification submenu", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    mocks.setSpaceNotificationSetting.mockReset().mockResolvedValue(null);
    useNotificationStore.getState().reset();
    useNotificationStore.setState({
      setSpaceNotificationSetting: mocks.setSpaceNotificationSetting,
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useNotificationStore.getState().reset();
  });

  async function renderActions(space: SpaceSummary): Promise<ContextAction[]> {
    let captured: ContextAction[] = [];
    function Harness() {
      captured = useSpaceContextActions(space);
      return null;
    }
    await act(async () => {
      root.render(<Harness />);
    });
    return captured;
  }

  function findSubmenu(actions: ContextAction[]): ContextActionSubmenu | undefined {
    return actions.find(
      (action): action is ContextActionSubmenu =>
        action.kind === "submenu" && action.id === "space.notifications",
    );
  }

  it("places Notifications right after Space Settings and before Leave Space", async () => {
    const actions = await renderActions(makeSpace());
    const ids = actions.map((action) => action.id);
    const settingsIdx = ids.indexOf("space.open-settings");
    const notificationsIdx = ids.indexOf("space.notifications");
    const beforeLeaveIdx = ids.indexOf("space.before-leave");
    expect(settingsIdx).toBeGreaterThanOrEqual(0);
    expect(notificationsIdx).toBe(settingsIdx + 1);
    expect(beforeLeaveIdx).toBe(notificationsIdx + 1);
  });

  it("omits Notifications completely for invited spaces", async () => {
    const actions = await renderActions(makeSpace({ membership: "Invited" }));
    expect(findSubmenu(actions)).toBeUndefined();
  });

  it("disables the Notifications trigger for Empty joined spaces", async () => {
    const space = makeSpace();
    useNotificationStore.setState({
      spaceNotifications: {
        [spaceUnreadKey(space.client_id, space.space_id)]: makeNotificationState({
          joined_room_count: 0,
          notification_mode: "Empty",
          all_default: true,
        }),
      },
    });

    const submenu = findSubmenu(await renderActions(space))!;
    expect(submenu.disabled).toBe(true);
    expect(submenu.icon).toBe(Bell);
    const status = submenu.items.find((item): item is ContextActionLabel => item.kind === "label");
    expect(status?.label).toBe("No joined rooms");
  });

  it("shows Custom badge, notification room count label, and enables all options for Mixed spaces", async () => {
    const space = makeSpace();
    useNotificationStore.setState({
      spaceNotifications: {
        [spaceUnreadKey(space.client_id, space.space_id)]: makeNotificationState({
          joined_room_count: 6,
          notification_mode: "Mixed",
          all_default: false,
        }),
      },
    });

    const submenu = findSubmenu(await renderActions(space))!;
    expect(submenu.disabled).toBe(false);
    expect(submenu.badge).toBe("Custom");
    expect(submenu.icon).toBe(Bell);

    const status = submenu.items.find((item): item is ContextActionLabel => item.kind === "label");
    expect(status?.label).toBe("Custom notifications (6 rooms)");

    const radio = submenu.items.find((item): item is ContextActionRadioGroup => item.kind === "radio-group")!;
    expect(radio.value).toBe("");
    expect(radio.options.every((option) => option.disabled === false)).toBe(true);

    const defaultItem = submenu.items.find(
      (item): item is ContextActionItem => item.kind === "item" && item.id === "space.notifications.default",
    )!;
    expect(defaultItem.disabled).toBe(false);
  });

  it("checks and disables uniform mode, matches trigger icon, and disables Use default when all_default is true", async () => {
    const space = makeSpace();
    const key = spaceUnreadKey(space.client_id, space.space_id);

    useNotificationStore.setState({
      spaceNotifications: {
        [key]: makeNotificationState({
          notification_mode: "Muted",
          all_default: false,
        }),
      },
    });
    const mutedSubmenu = findSubmenu(await renderActions(space))!;
    expect(mutedSubmenu.icon).toBe(BellOff);
    expect(mutedSubmenu.badge).toBeUndefined();
    const mutedRadio = mutedSubmenu.items.find(
      (item): item is ContextActionRadioGroup => item.kind === "radio-group",
    )!;
    expect(mutedRadio.value).toBe("DontNotify");
    expect(mutedRadio.options.find((o) => o.value === "DontNotify")?.disabled).toBe(true);
    expect(mutedRadio.options.find((o) => o.value === "Notify")?.disabled).toBe(false);
    expect(
      mutedSubmenu.items.find(
        (item): item is ContextActionItem => item.kind === "item" && item.id === "space.notifications.default",
      )?.disabled,
    ).toBe(false);

    useNotificationStore.setState({
      spaceNotifications: {
        [key]: makeNotificationState({
          notification_mode: "MentionsOnly",
          all_default: true,
        }),
      },
    });
    const mentionsSubmenu = findSubmenu(await renderActions(space))!;
    expect(mentionsSubmenu.icon).toBe(MessageCircle);
    const mentionsRadio = mentionsSubmenu.items.find(
      (item): item is ContextActionRadioGroup => item.kind === "radio-group",
    )!;
    expect(mentionsRadio.value).toBe("MentionsOnly");
    expect(mentionsRadio.options.find((o) => o.value === "MentionsOnly")?.disabled).toBe(true);
    expect(
      mentionsSubmenu.items.find(
        (item): item is ContextActionItem => item.kind === "item" && item.id === "space.notifications.default",
      )?.disabled,
    ).toBe(true);
  });

  it("shows live pending progress and keeps non-applying modes enabled for supersede", async () => {
    const space = makeSpace();
    const key = spaceUnreadKey(space.client_id, space.space_id);
    useNotificationStore.setState({
      spaceNotifications: {
        [key]: makeNotificationState({
          notification_mode: "AllMessages",
          all_default: true,
        }),
      },
      pendingSpaceNotifications: {
        [key]: {
          clientId: space.client_id,
          spaceId: space.space_id,
          spaceName: space.display_name,
          mode: "DontNotify",
          operationId: 7,
          totalRooms: 10,
          completedRooms: 3,
          failedRooms: 0,
        },
      },
    });

    const submenu = findSubmenu(await renderActions(space))!;
    const status = submenu.items.find((item): item is ContextActionLabel => item.kind === "label");
    expect(status?.label).toBe("Updating 3 / 10…");

    const radio = submenu.items.find(
      (item): item is ContextActionRadioGroup => item.kind === "radio-group",
    )!;
    expect(radio.options.find((o) => o.value === "DontNotify")?.disabled).toBe(true);
    expect(radio.options.find((o) => o.value === "Notify")?.disabled).toBe(false);
    expect(radio.options.find((o) => o.value === "MentionsOnly")?.disabled).toBe(false);

    const defaultItem = submenu.items.find(
      (item): item is ContextActionItem => item.kind === "item" && item.id === "space.notifications.default",
    )!;
    expect(defaultItem.disabled).toBe(false);

    radio.onValueChange("MentionsOnly");
    expect(mocks.setSpaceNotificationSetting).toHaveBeenCalledWith(
      "client-1",
      "!space:example.org",
      "Engineering",
      "MentionsOnly",
    );

    defaultItem.onSelect();
    expect(mocks.setSpaceNotificationSetting).toHaveBeenLastCalledWith(
      "client-1",
      "!space:example.org",
      "Engineering",
      "Default",
    );
  });
});
