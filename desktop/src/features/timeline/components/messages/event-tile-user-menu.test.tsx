// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { UserMenuRoomContext } from "@/components/user-context-menu";
import { resetRoomPermissionsCache } from "@/features/permissions";
import { resetRoomPowerLevelTagsCache, UserContextMenuProvider } from "@/features/room-members";
import { UserInfoPopoverProvider } from "@/features/user-info-popover";
import { EventTile } from "./event-tile";
import { cleanupEventTileFixture, createEventTileFixture, sharedProps, textEvent } from "./event-tile-test-harness";

const mocks = vi.hoisted(() => ({
  getMyProfile: vi.fn(async () => ({ user_id: "@me:example.com" })),
  getRoomPermissions: vi.fn(async () => ({ can_change_roles: true })),
  getRoomMembers: vi.fn(async () => [
    { user_id: "@alice:example.com", role: "Moderator", power_level: 50, is_creator: false },
  ]),
  getRoomPowerLevels: vi.fn(async () => ({
    current_user_id: "@me:example.com",
    current_user_power_level: 100,
    current_user_is_creator: false,
    creator_user_ids: [],
    can_edit: true,
    defaults: {
      users_default: 0,
      events_default: 0,
      state_default: 50,
      ban: 50,
      kick: 50,
      redact: 50,
      invite: 0,
      notifications_room: 50,
    },
    events: {},
    users: [
      { user_id: "@me:example.com", display_name: "Me", avatar_url: null, power_level: 100, can_edit: false },
      { user_id: "@alice:example.com", display_name: "Alice", avatar_url: null, power_level: 50, can_edit: true },
    ],
  })),
  getRoomPowerLevelTags: vi.fn(async () => ({
    source: "None",
    tags: [],
    can_edit: true,
  })),
  setRoomUserPowerLevel: vi.fn(async () => {}),
  copy: vi.fn(async () => {}),
}));
vi.mock("@/core/bridge/profile", async (original) => ({
  ...await original<typeof import("@/core/bridge/profile")>(), getMyProfile: mocks.getMyProfile,
}));
vi.mock("@/core/bridge/rooms", async (original) => ({
  ...await original<typeof import("@/core/bridge/rooms")>(),
  getRoomPermissions: mocks.getRoomPermissions,
  getRoomMembers: mocks.getRoomMembers,
  getRoomPowerLevels: mocks.getRoomPowerLevels,
  getRoomPowerLevelTags: mocks.getRoomPowerLevelTags,
  setRoomUserPowerLevel: mocks.setRoomUserPowerLevel,
}));
vi.mock("@/lib/clipboard", () => ({ writeClipboardText: mocks.copy }));

describe("timeline participant menus", () => {
  let fixture: ReturnType<typeof createEventTileFixture>;

  async function render(senderId: string) {
    fixture = createEventTileFixture();
    const props = sharedProps();
    await act(async () => fixture.root.render(
      <UserContextMenuProvider>
        <UserMenuRoomContext.Provider value={props.roomId}>
          <UserInfoPopoverProvider>
            <ol><EventTile event={textEvent({ id: "$message", senderId })}
              isHighlighted={false} isPickerOpen={false} repliedToEvent={null} sharedProps={props} showSender /></ol>
          </UserInfoPopoverProvider>
        </UserMenuRoomContext.Provider>
      </UserContextMenuProvider>,
    ));
  }

  async function openOn(selector: string) {
    const trigger = fixture.container.querySelector(selector)!;
    await act(async () => {
      trigger.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 12, clientY: 24 }));
    });
    return Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  }

  afterEach(async () => {
    await cleanupEventTileFixture(fixture);
    resetRoomPermissionsCache();
    resetRoomPowerLevelTagsCache();
    vi.clearAllMocks();
  });

  it.each([".mx_EventTile_avatar [data-slot=avatar]", ".mx_SenderProfile span"])(
    "opens the shared room actions from %s and copies the sender's MXID", async (selector) => {
      await render("@alice:example.com");
      expect(mocks.getRoomMembers).not.toHaveBeenCalled();
      const items = await openOn(selector);
      expect(items.map((item) => item.textContent)).toEqual(["Open DM", "Copy User MXID", "Change role", "Ignore user"]);
      expect(mocks.getRoomMembers).toHaveBeenCalledWith("client-1", "!room:example.com");
      await act(async () => items.find((item) => item.textContent === "Copy User MXID")!.click());
      expect(mocks.copy).toHaveBeenCalledWith("@alice:example.com");
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    },
  );

  it("limits the sender menu to copy for your own message", async () => {
    await render("@me:example.com");
    expect((await openOn(".mx_SenderProfile")).map((item) => item.textContent)).toEqual(["Copy User MXID"]);
    expect(mocks.getRoomMembers).not.toHaveBeenCalled();
  });

  it("commits equal-level promotion after the timeline context menu closes", async () => {
    await render("@alice:example.com");
    const items = await openOn(".mx_SenderProfile span");
    const changeRole = items.find((item) => item.textContent === "Change role")!;
    await act(async () => {
      changeRole.focus();
      changeRole.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
      changeRole.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
    });
    const adminOption = await vi.waitFor(() => {
      const option = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'))
        .find((item) => item.textContent?.includes("Administrator"));
      expect(option).toBeTruthy();
      return option!;
    });
    await act(async () => {
      adminOption.click();
    });
    const dialog = await vi.waitFor(() => {
      const el = document.querySelector<HTMLElement>('[role="dialog"]');
      expect(el?.textContent).toContain("to your level?");
      return el!;
    });
    const applyButton = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button"))
      .find((button) => button.textContent?.trim() === "Apply role")!;
    await act(async () => {
      applyButton.click();
    });
    expect(mocks.setRoomUserPowerLevel).toHaveBeenCalledWith(
      "client-1",
      "!room:example.com",
      "@alice:example.com",
      100,
    );
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
