// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemberPresence,
  MemberRole,
  type AppEvent,
  type MemberInfo,
  type RoomModerationState,
  type RoomPowerLevelState,
  type RoomPowerLevelTags,
} from "@/core/types";
import { RoomPeopleProvider } from "../../context/room-people-context";
import { MembersSettings } from "../../components/room-settings/room-members-settings";
import { RoomRolesSettingsTab } from "./room-roles-settings-tab";

vi.mock("@emoji-mart/react", () => ({
  default: () => null,
}));
vi.mock("@emoji-mart/data", () => ({
  default: {},
}));

const subscribers = vi.hoisted(() => new Set<(event: AppEvent) => void>());
vi.mock("@/core/bridge/events", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/core/bridge/events")>(),
  onCoreEvent: (listener: (event: AppEvent) => void) => {
    subscribers.add(listener);
    return () => subscribers.delete(listener);
  },
}));

const roomBridgeMocks = vi.hoisted(() => ({
  getRoomEmoticonState: vi.fn(),
  getRoomMembers: vi.fn(),
  getRoomModerationState: vi.fn(),
  getRoomPowerLevels: vi.fn(),
  getRoomPowerLevelTags: vi.fn(),
  setRoomPowerLevelTags: vi.fn(),
  uploadPowerLevelTagIcon: vi.fn(),
  uploadPowerLevelTagIconFile: vi.fn(),
  setRoomEventPowerLevel: vi.fn(),
  setRoomUserPowerLevel: vi.fn(),
  updateRoomPowerLevelDefaults: vi.fn(),
}));

const profileBridgeMocks = vi.hoisted(() => ({
  getAccountEmoticonState: vi.fn(),
}));

const spaceBridgeMocks = vi.hoisted(() => ({
  getSpaceMembers: vi.fn(),
  getSpaceModerationState: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => ({
  getRoomEmoticonState: (...args: unknown[]) => roomBridgeMocks.getRoomEmoticonState(...args),
  getRoomMembers: (...args: unknown[]) => roomBridgeMocks.getRoomMembers(...args),
  getRoomModerationState: (...args: unknown[]) => roomBridgeMocks.getRoomModerationState(...args),
  getRoomPowerLevels: (...args: unknown[]) => roomBridgeMocks.getRoomPowerLevels(...args),
  getRoomPowerLevelTags: (...args: unknown[]) => roomBridgeMocks.getRoomPowerLevelTags(...args),
  setRoomPowerLevelTags: (...args: unknown[]) => roomBridgeMocks.setRoomPowerLevelTags(...args),
  uploadPowerLevelTagIcon: (...args: unknown[]) => roomBridgeMocks.uploadPowerLevelTagIcon(...args),
  uploadPowerLevelTagIconFile: (...args: unknown[]) => roomBridgeMocks.uploadPowerLevelTagIconFile(...args),
  setRoomEventPowerLevel: (...args: unknown[]) => roomBridgeMocks.setRoomEventPowerLevel(...args),
  setRoomUserPowerLevel: (...args: unknown[]) => roomBridgeMocks.setRoomUserPowerLevel(...args),
  updateRoomPowerLevelDefaults: (...args: unknown[]) => roomBridgeMocks.updateRoomPowerLevelDefaults(...args),
}));

vi.mock("@/core/bridge/profile", () => ({
  getAccountEmoticonState: (...args: unknown[]) => profileBridgeMocks.getAccountEmoticonState(...args),
}));

vi.mock("@/core/bridge/spaces", () => ({
  getSpaceMembers: (...args: unknown[]) => spaceBridgeMocks.getSpaceMembers(...args),
  getSpaceModerationState: (...args: unknown[]) => spaceBridgeMocks.getSpaceModerationState(...args),
}));

function makeMember(overrides: Partial<MemberInfo> = {}): MemberInfo {
  return {
    user_id: "@user:example.org",
    display_name: "User",
    avatar_url: null,
    role: MemberRole.Member,
    presence: MemberPresence.Unknown,
    power_level: 0,
    is_creator: false,
    membership: "Joined",
    ...overrides,
  };
}

function makePowerLevels(overrides: Partial<RoomPowerLevelState> = {}): RoomPowerLevelState {
  return {
    can_edit: true,
    creator_user_ids: [],
    current_user_id: "@admin:example.org",
    current_user_is_creator: false,
    current_user_power_level: 100,
    defaults: {
      ban: 50,
      events_default: 0,
      invite: 0,
      kick: 50,
      notifications_room: 50,
      redact: 50,
      state_default: 50,
      users_default: 0,
    },
    events: [],
    users: [],
    ...overrides,
  };
}

function makeModeration(): RoomModerationState {
  return {
    banned_users: [],
    can_ban_users: true,
    can_change_power_levels: true,
    current_user_power_level: 100,
    message_send_power_level: 0,
    muted_users: [],
  };
}

function setInputValue(input: HTMLInputElement, value: string) {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }));
}

describe("PowerLevelTagsSection", () => {
  let container: HTMLDivElement;
  let root: Root;
  let reloadPermissions: ReturnType<typeof vi.fn<() => Promise<void>>>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    reloadPermissions = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);

    Object.values(roomBridgeMocks).forEach((mock) => mock.mockReset());
    Object.values(profileBridgeMocks).forEach((mock) => mock.mockReset());
    Object.values(spaceBridgeMocks).forEach((mock) => mock.mockReset());

    roomBridgeMocks.getRoomEmoticonState.mockResolvedValue({
      can_edit: false,
      can_repair: false,
      emoji_meta: [],
      emoji_repairs: [],
      image_packs: [],
      missing_sidecars: [],
      orphaned_meta: [],
      packs: [],
      repair_requests: [],
    });
    profileBridgeMocks.getAccountEmoticonState.mockResolvedValue({
      can_create_pack: false,
      emoji_meta: [],
      emoji_repairs: [],
      global_packs: [],
      owned_image_packs: [],
      owned_packs: [],
      room_references: [],
    });

    const members = [
      makeMember({ user_id: "@admin:example.org", display_name: "Alex", role: MemberRole.Administrator, power_level: 100 }),
      makeMember({ user_id: "@helper:example.org", display_name: "Robin", role: MemberRole.Member, power_level: 25 }),
    ];
    roomBridgeMocks.getRoomMembers.mockResolvedValue(members);
    spaceBridgeMocks.getSpaceMembers.mockResolvedValue(members);
    roomBridgeMocks.getRoomModerationState.mockResolvedValue(makeModeration());
    spaceBridgeMocks.getSpaceModerationState.mockResolvedValue(makeModeration());
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValue(makePowerLevels());
    roomBridgeMocks.getRoomPowerLevelTags.mockResolvedValue({
      source: "Cinny",
      can_edit: true,
      tags: [{ level: 100, name: "Admin", color: "#e5484d", icon: null }],
    } satisfies RoomPowerLevelTags);
    roomBridgeMocks.setRoomPowerLevelTags.mockResolvedValue(undefined);
    roomBridgeMocks.uploadPowerLevelTagIcon.mockResolvedValue("mxc://example.org/icon-uploaded");
    roomBridgeMocks.uploadPowerLevelTagIconFile.mockResolvedValue("mxc://example.org/icon-uploaded");
    roomBridgeMocks.setRoomUserPowerLevel.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  async function renderSettings(kind: "room" | "space" = "room") {
    await act(async () => {
      root.render(
        <RoomPeopleProvider
          clientId="client-1"
          roomId={kind === "space" ? "!space:example.org" : "!room:example.org"}
          kind={kind}
          name={kind === "space" ? "Community" : "Workshop"}
          onPermissionsChanged={reloadPermissions}
        >
          <MembersSettings canInvite={false} />
          <RoomRolesSettingsTab />
        </RoomPeopleProvider>,
      );
    });
  }

  function findButton(label: string, scope: ParentNode = document): HTMLButtonElement | null {
    return Array.from(scope.querySelectorAll<HTMLButtonElement>("button"))
      .find((btn) => (btn.getAttribute("aria-label") || btn.textContent)?.trim() === label) ?? null;
  }

  it("creates, renames, recolors, deletes tags and rejects duplicate levels", async () => {
    let stored: RoomPowerLevelTags = {
      source: "Cinny",
      can_edit: true,
      tags: [{ level: 100, name: "Admin", color: "#e5484d", icon: null }],
    };
    roomBridgeMocks.getRoomPowerLevelTags.mockImplementation(async () => structuredClone(stored));
    roomBridgeMocks.setRoomPowerLevelTags.mockImplementation(async (_c, _r, next) => {
      stored = { source: "Cinny", can_edit: true, tags: next };
    });

    await renderSettings();
    expect(container.textContent).toContain("Level 25");

    // Name untagged level 25 -> Helper
    await act(async () => findButton("Name this level", container)!.click());
    const dialog = document.querySelector("[role='dialog']")!;
    const nameInput = dialog.querySelector<HTMLInputElement>("input[placeholder='Helper']")!;
    const hexInput = dialog.querySelector<HTMLInputElement>("input[placeholder='#30A46C']")!;
    await act(async () => {
      setInputValue(nameInput, "Helper");
      setInputValue(hexInput, "#30A46C");
    });
    await act(async () => findButton("Save", dialog)!.click());

    expect(roomBridgeMocks.setRoomPowerLevelTags).toHaveBeenLastCalledWith(
      "client-1",
      "!room:example.org",
      expect.arrayContaining([
        { level: 100, name: "Admin", color: "#e5484d", icon: null },
        { level: 25, name: "Helper", color: "#30A46C", icon: null },
      ]),
    );

    // Duplicate level rejected before save
    await act(async () => findButton("Add role name", container)!.click());
    const dupDialog = document.querySelector("[role='dialog']")!;
    const dupName = dupDialog.querySelector<HTMLInputElement>("input[placeholder='Helper']")!;
    const dupLevel = dupDialog.querySelector<HTMLInputElement>("input[type='number']")!;
    await act(async () => {
      setInputValue(dupName, "Duplicate");
      setInputValue(dupLevel, "25");
    });
    expect(dupDialog.textContent).toContain("Level 25 already has a role name");
    expect(findButton("Save", dupDialog)!.disabled).toBe(true);
    await act(async () => findButton("Cancel", dupDialog)!.click());

    // Rename & recolor Helper -> Guide (#2255AA)
    await act(async () => findButton("Edit Helper", container)!.click());
    const editDialog = document.querySelector("[role='dialog']")!;
    await act(async () => {
      setInputValue(editDialog.querySelector<HTMLInputElement>("input[placeholder='Helper']")!, "Guide");
      setInputValue(editDialog.querySelector<HTMLInputElement>("input[placeholder='#30A46C']")!, "#2255AA");
    });
    await act(async () => findButton("Save", editDialog)!.click());
    expect(roomBridgeMocks.setRoomPowerLevelTags).toHaveBeenLastCalledWith(
      "client-1",
      "!room:example.org",
      expect.arrayContaining([
        { level: 25, name: "Guide", color: "#2255AA", icon: null },
      ]),
    );

    // Delete Guide with confirmation explaining members keep their power level
    await act(async () => findButton("Delete Guide", container)!.click());
    const deleteDialog = document.querySelector("[role='dialog']")!;
    expect(deleteDialog.textContent).toContain("Members keep their current power level");
    await act(async () => findButton("Remove name", deleteDialog)!.click());
    expect(roomBridgeMocks.setRoomPowerLevelTags).toHaveBeenLastCalledWith(
      "client-1",
      "!room:example.org",
      [{ level: 100, name: "Admin", color: "#e5484d", icon: null }],
    );
  });

  it("uploads a role icon image and saves the returned mxc URI", async () => {
    await renderSettings();
    await act(async () => findButton("Add role name", container)!.click());
    const dialog = document.querySelector("[role='dialog']")!;
    await act(async () => {
      setInputValue(dialog.querySelector<HTMLInputElement>("input[placeholder='Helper']")!, "Helper");
      setInputValue(dialog.querySelector<HTMLInputElement>("input[type='number']")!, "25");
    });
    const fileInput = dialog.querySelector<HTMLInputElement>("input[type='file']")!;
    const file = new File([new Uint8Array([137, 80, 78, 71])], "badge.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [file], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await vi.waitFor(() => {
      expect(roomBridgeMocks.uploadPowerLevelTagIconFile).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        file,
      );
    });
    expect(roomBridgeMocks.uploadPowerLevelTagIcon).not.toHaveBeenCalled();
    await act(async () => findButton("Save", dialog)!.click());
    expect(roomBridgeMocks.setRoomPowerLevelTags).toHaveBeenCalledWith(
      "client-1",
      "!room:example.org",
      expect.arrayContaining([
        {
          level: 25,
          name: "Helper",
          color: null,
          icon: {
            kind: "image",
            mxc: "mxc://example.org/icon-uploaded",
            width: null,
            height: null,
            mimetype: "image/png",
          },
        },
      ]),
    );
  });

  it("rejects role icon images over 8 MiB before uploading", async () => {
    await renderSettings();
    await act(async () => findButton("Add role name", container)!.click());
    const dialog = document.querySelector("[role='dialog']")!;
    const fileInput = dialog.querySelector<HTMLInputElement>("input[type='file']")!;
    const oversized = new File([new Uint8Array(1)], "huge.png", { type: "image/png" });
    Object.defineProperty(oversized, "size", { value: 8 * 1024 * 1024 + 1 });
    Object.defineProperty(fileInput, "files", { value: [oversized], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(dialog.textContent).toContain("Role icon images cannot exceed 8 MiB.");
    expect(roomBridgeMocks.uploadPowerLevelTagIconFile).not.toHaveBeenCalled();
    expect(roomBridgeMocks.uploadPowerLevelTagIcon).not.toHaveBeenCalled();
  });

  it("separates rename-only and assign-only gating and shows MSC3949 source notice", async () => {
    // Rename-only: tags.can_edit = true, levels.can_edit = false
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValue(makePowerLevels({ can_edit: false, current_user_power_level: 25 }));
    roomBridgeMocks.getRoomPowerLevelTags.mockResolvedValue({
      source: "Msc3949",
      can_edit: true,
      tags: [{ level: 25, name: "Helper", color: null, icon: null }],
    });
    await renderSettings();
    expect(findButton("Add role name", container)).not.toBeNull();
    expect(container.textContent).toContain("m.room.power_level_tags (MSC3949)");
    expect(container.querySelector("[aria-label='Change role for Robin']")).toBeNull();
    expect(container.textContent).toContain("You can view these permissions");

    // Assign-only: tags.can_edit = false, levels.can_edit = true
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValue(makePowerLevels({ can_edit: true, current_user_power_level: 100 }));
    roomBridgeMocks.getRoomPowerLevelTags.mockResolvedValue({
      source: "Cinny",
      can_edit: false,
      tags: [{ level: 25, name: "Helper", color: null, icon: null }],
    });
    await renderSettings();
    await act(async () => {
      for (const listener of subscribers) {
        listener({ domain: "RoomUpdated", payload: { client_id: "client-1", room_id: "!room:example.org" } });
      }
    });
    await vi.waitFor(() => {
      expect(findButton("Add role name", container)).toBeNull();
      expect(container.textContent).toContain("you need permission to edit them");
      expect(container.querySelector("[aria-label='Change role for Robin']")).not.toBeNull();
    });
  });

  it("shows read-only Creator row in v12 rooms, supports spaces, and warns before equal-level promotion", async () => {
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValue(makePowerLevels({
      creator_user_ids: ["@founder:example.org"],
      current_user_id: "@admin:example.org",
      current_user_is_creator: false,
      current_user_power_level: 100,
    }));
    roomBridgeMocks.getRoomMembers.mockResolvedValue([
      makeMember({ user_id: "@founder:example.org", display_name: "Founder", role: MemberRole.Administrator, power_level: null, is_creator: true }),
      makeMember({ user_id: "@admin:example.org", display_name: "Alex", role: MemberRole.Administrator, power_level: 100 }),
      makeMember({ user_id: "@helper:example.org", display_name: "Robin", role: MemberRole.Member, power_level: 25 }),
    ]);

    await renderSettings("room");
    expect(container.textContent).toContain("Creator");
    expect(container.textContent).toContain("Unlimited · Read-only");
    // Cannot change Creator's role
    expect(container.querySelector("[aria-label='Change role for Founder']")).toBeNull();

    // Promoting Robin to level 100 (Alex's own level) shows equal-level AlertDialog warning
    const roleTrigger = container.querySelector<HTMLButtonElement>("[aria-label='Change role for Robin']")!;
    await act(async () => {
      roleTrigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
    });
    const adminItem = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitemradio"]'))
      .find((item) => item.textContent?.includes("Admin"))!;
    expect(adminItem).toBeDefined();
    await act(async () => adminItem.click());

    const alertDialog = document.querySelector("[role='alertdialog']")!;
    expect(alertDialog).not.toBeNull();
    expect(alertDialog.textContent).toContain("matches your own power level");
    expect(alertDialog.textContent).toContain("@helper:example.org");
    await act(async () => findButton("Cancel", alertDialog)!.click());

    // Space roles settings reuse the same Role names editor
    await renderSettings("space");
    expect(spaceBridgeMocks.getSpaceMembers).toHaveBeenCalledWith("client-1", "!space:example.org");
    expect(roomBridgeMocks.getRoomPowerLevelTags).toHaveBeenCalledWith("client-1", "!space:example.org");
    expect(container.textContent).toContain("Role names");
  });

  it("restores keyboard focus to the row after naming an untagged level and deleting a tag", async () => {
    let stored: RoomPowerLevelTags = {
      source: "Cinny",
      can_edit: true,
      tags: [{ level: 100, name: "Admin", color: "#e5484d", icon: null }],
    };
    roomBridgeMocks.getRoomPowerLevelTags.mockImplementation(async () => structuredClone(stored));
    roomBridgeMocks.setRoomPowerLevelTags.mockImplementation(async (_c, _r, next) => {
      stored = { source: "Cinny", can_edit: true, tags: next };
    });

    await renderSettings();
    expect(container.textContent).toContain("1 member");
    expect(container.textContent).not.toContain("1 members");

    const nameBtn = findButton("Name this level", container)!;
    nameBtn.focus();
    await act(async () => nameBtn.click());
    const addDialog = document.querySelector("[role='dialog']")!;
    await act(async () => setInputValue(addDialog.querySelector<HTMLInputElement>("input[placeholder='Helper']")!, "Helper"));
    await act(async () => findButton("Save", addDialog)!.click());
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(findButton("Edit Helper", container));
    });

    const deleteBtn = findButton("Delete Helper", container)!;
    deleteBtn.focus();
    await act(async () => deleteBtn.click());
    const delDialog = document.querySelector("[role='dialog']")!;
    await act(async () => findButton("Remove name", delDialog)!.click());
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(findButton("Name this level", container));
    });
  });
});
