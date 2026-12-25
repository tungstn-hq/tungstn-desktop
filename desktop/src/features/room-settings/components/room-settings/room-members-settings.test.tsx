// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  UserInfoPopoverContext,
  type UserInfoPopoverContextValue,
} from "@/components/user-info-popover-trigger";
import {
  MemberPresence,
  MemberRole,
  type AppEvent,
  type MemberInfo,
  type RoomModerationMember,
  type RoomModerationState,
  type RoomPowerLevelState,
  type RoomPowerLevelTags,
} from "@/core/types";
import { RoomPeopleProvider } from "../../context/room-people-context";
import { MembersSettings } from "./room-members-settings";

const subscribers = vi.hoisted(() => new Set<(event: AppEvent) => void>());
vi.mock("@/core/bridge/events", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/core/bridge/events")>(),
  onCoreEvent: (listener: (event: AppEvent) => void) => {
    subscribers.add(listener);
    return () => subscribers.delete(listener);
  },
}));

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: toastMocks,
}));

const clipboardMocks = vi.hoisted(() => ({
  writeClipboardText: vi.fn(async () => undefined),
}));
vi.mock("@/lib/clipboard", () => clipboardMocks);

const roomBridgeMocks = vi.hoisted(() => ({
  getRoomMembers: vi.fn(),
  getRoomPowerLevels: vi.fn(),
  getRoomPowerLevelTags: vi.fn(),
  getRoomModerationState: vi.fn(),
  setRoomUserPowerLevel: vi.fn(),
  muteRoomUser: vi.fn(),
  unmuteRoomUser: vi.fn(),
  kickRoomUser: vi.fn(),
  banRoomUser: vi.fn(),
  unbanRoomUser: vi.fn(),
  inviteUser: vi.fn(),
}));

const spaceBridgeMocks = vi.hoisted(() => ({
  getSpaceMembers: vi.fn(),
  getSpaceModerationState: vi.fn(),
  muteSpaceUser: vi.fn(),
  unmuteSpaceUser: vi.fn(),
  kickSpaceUser: vi.fn(),
  banSpaceUser: vi.fn(),
  unbanSpaceUser: vi.fn(),
}));

vi.mock("@/core/bridge/rooms", () => roomBridgeMocks);
vi.mock("@/core/bridge/spaces", () => spaceBridgeMocks);

function makeMember(overrides: Partial<MemberInfo> = {}): MemberInfo {
  return {
    user_id: "@member:example.org",
    display_name: "Member",
    avatar_url: null,
    role: MemberRole.Member,
    presence: MemberPresence.Unknown,
    power_level: 0,
    is_creator: false,
    membership: "Joined",
    ...overrides,
  };
}

function makeModerationMember(overrides: Partial<RoomModerationMember> = {}): RoomModerationMember {
  return {
    user_id: "@target:example.org",
    display_name: "Target User",
    avatar_url: null,
    power_level: -1,
    reason: null,
    acted_by: null,
    acted_by_display_name: null,
    can_mute: false,
    can_unmute: true,
    can_ban: true,
    can_unban: true,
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
    users: [
      {
        user_id: "@admin:example.org",
        display_name: "Alex Admin",
        avatar_url: null,
        power_level: 100,
        can_edit: false,
      },
    ],
    ...overrides,
  };
}

function makeModeration(overrides: Partial<RoomModerationState> = {}): RoomModerationState {
  return {
    banned_users: [],
    can_ban_users: true,
    can_change_power_levels: true,
    current_user_power_level: 100,
    message_send_power_level: 0,
    muted_users: [],
    ...overrides,
  };
}

function makeTags(overrides: Partial<RoomPowerLevelTags> = {}): RoomPowerLevelTags {
  return {
    source: "None",
    tags: [],
    can_edit: true,
    ...overrides,
  };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function openDropdown(trigger: HTMLElement): void {
  trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, ctrlKey: false }));
}

function findButton(label: string, scope: ParentNode = document): HTMLButtonElement | null {
  return (
    Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => (btn.getAttribute("aria-label") || btn.textContent)?.trim() === label,
    ) ?? null
  );
}

function findButtonContaining(text: string, scope: ParentNode = document): HTMLButtonElement | null {
  return (
    Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find((btn) =>
      btn.textContent?.includes(text),
    ) ?? null
  );
}

function findMenuItem(text: string): HTMLElement | null {
  return (
    Array.from(
      document.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]'),
    ).find((item) => item.textContent?.includes(text)) ?? null
  );
}

describe("MembersSettings (Rooms & Spaces)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let reloadPermissions: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let openPopoverMock: ReturnType<typeof vi.fn<UserInfoPopoverContextValue["open"]>>;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    subscribers.clear();

    reloadPermissions = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    openPopoverMock = vi.fn<UserInfoPopoverContextValue["open"]>();
    toastMocks.success.mockReset();
    toastMocks.warning.mockReset();
    toastMocks.error.mockReset();
    clipboardMocks.writeClipboardText.mockReset().mockResolvedValue(undefined);

    Object.values(roomBridgeMocks).forEach((mock) => mock.mockReset());
    Object.values(spaceBridgeMocks).forEach((mock) => mock.mockReset());

    roomBridgeMocks.getRoomMembers.mockResolvedValue([
      makeMember({ user_id: "@admin:example.org", display_name: "Alex Admin", role: MemberRole.Administrator, power_level: 100 }),
      makeMember({ user_id: "@mod:example.org", display_name: "Morgan Mod", role: MemberRole.Moderator, power_level: 50 }),
      makeMember({ user_id: "@blair:matrix.org", display_name: "Blair", role: MemberRole.Member, power_level: 0 }),
    ]);
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValue(makePowerLevels());
    roomBridgeMocks.getRoomPowerLevelTags.mockResolvedValue(makeTags());
    roomBridgeMocks.getRoomModerationState.mockResolvedValue(makeModeration());
    roomBridgeMocks.setRoomUserPowerLevel.mockResolvedValue(undefined);
    roomBridgeMocks.muteRoomUser.mockResolvedValue(undefined);
    roomBridgeMocks.unmuteRoomUser.mockResolvedValue(undefined);
    roomBridgeMocks.kickRoomUser.mockResolvedValue(undefined);
    roomBridgeMocks.banRoomUser.mockResolvedValue(undefined);
    roomBridgeMocks.unbanRoomUser.mockResolvedValue(undefined);
    roomBridgeMocks.inviteUser.mockResolvedValue(undefined);

    spaceBridgeMocks.getSpaceMembers.mockResolvedValue([
      makeMember({ user_id: "@admin:example.org", display_name: "Alex Admin", role: MemberRole.Administrator, power_level: 100 }),
      makeMember({ user_id: "@blair:matrix.org", display_name: "Blair", role: MemberRole.Member, power_level: 0 }),
    ]);
    spaceBridgeMocks.getSpaceModerationState.mockResolvedValue(makeModeration());
    spaceBridgeMocks.muteSpaceUser.mockResolvedValue(undefined);
    spaceBridgeMocks.unmuteSpaceUser.mockResolvedValue(undefined);
    spaceBridgeMocks.kickSpaceUser.mockResolvedValue(undefined);
    spaceBridgeMocks.banSpaceUser.mockResolvedValue(undefined);
    spaceBridgeMocks.unbanSpaceUser.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function renderMembers(options: {
    kind?: "room" | "space";
    canInvite?: boolean;
    canKick?: boolean;
    pendingAccessRequestCount?: number;
  } = {}) {
    const {
      kind = "room",
      canInvite = true,
      canKick = true,
      pendingAccessRequestCount = 0,
    } = options;

    await act(async () => {
      root.render(
        <UserInfoPopoverContext.Provider value={{ open: openPopoverMock }}>
          <RoomPeopleProvider
            clientId="client-1"
            roomId={kind === "space" ? "!space:example.org" : "!room:example.org"}
            kind={kind}
            name={kind === "space" ? "Engineering Space" : "Workshop"}
            onPermissionsChanged={reloadPermissions}
          >
            <MembersSettings
              canInvite={canInvite}
              canKick={canKick}
              pendingAccessRequestCount={pendingAccessRequestCount}
            />
          </RoomPeopleProvider>
        </UserInfoPopoverContext.Provider>,
      );
    });
  }

  it("renders framed skeletons while loading, then groups by role with avatars, MXIDs, You badge, and click-to-profile", async () => {
    let resolveMembers!: (members: MemberInfo[]) => void;
    roomBridgeMocks.getRoomMembers.mockImplementationOnce(
      () => new Promise((resolve) => { resolveMembers = resolve; }),
    );

    await renderMembers();
    expect(container.querySelector('[data-testid="members-loading-skeleton"]')).not.toBeNull();

    await act(async () => {
      resolveMembers([
        makeMember({ user_id: "@creator:example.org", display_name: "Founder", role: MemberRole.Administrator, power_level: null, is_creator: true }),
        makeMember({ user_id: "@admin:example.org", display_name: "Alex Admin", role: MemberRole.Administrator, power_level: 100 }),
        makeMember({ user_id: "@blair:matrix.org", display_name: "Blair", role: MemberRole.Member, power_level: 0 }),
      ]);
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="members-loading-skeleton"]')).toBeNull();
    });

    // Heading & calm metadata line without scolding read-only preamble
    expect(container.textContent).toContain("Members (3)");
    expect(container.textContent).toContain("3 members · Your role: Administrator");
    expect(container.textContent).not.toContain("Your role lets you view members");

    // Clean room hides empty moderation segments (no tablist) and hides search under 6 members
    expect(container.querySelector('[role="tablist"]')).toBeNull();
    expect(container.querySelector('input[role="searchbox"]')).toBeNull();

    // Tier headers ordered Creators -> Administrators -> Members
    const headers = Array.from(container.querySelectorAll<HTMLElement>('[data-slot="member-tier-header"]'))
      .map((el) => el.textContent?.trim());
    expect(headers).toEqual(["Creator· 1", "Administrator· 1", "Member· 1"]);

    // Avatars, full MXIDs, and You badge rendered
    expect(container.querySelectorAll('[data-slot="avatar"]').length).toBeGreaterThanOrEqual(3);
    expect(container.textContent).toContain("@blair:matrix.org");
    expect(container.textContent).toContain("You");

    // Clicking identity opens UserInfoPopover with roomId, kind, and initialMember
    const blairProfileBtn = findButton("View profile for Blair", container)!;
    expect(blairProfileBtn).not.toBeNull();
    await act(async () => { blairProfileBtn.click(); });
    expect(openPopoverMock).toHaveBeenCalledWith(
      "@blair:matrix.org",
      "client-1",
      expect.any(DOMRect),
      expect.objectContaining({
        roomId: "!room:example.org",
        kind: "room",
        initialMember: expect.objectContaining({ user_id: "@blair:matrix.org" }),
      }),
    );

    // Clicking Invite people opens multi-chip InvitePeopleDialog
    const inviteBtn = findButtonContaining("Invite people", container)!;
    await act(async () => { inviteBtn.click(); });
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Invite people to Workshop");
  });

  it("supports fuzzy search, :homeserver filtering, empty state clear, and cross-segment jump hints", async () => {
    roomBridgeMocks.getRoomMembers.mockResolvedValue([
      makeMember({ user_id: "@admin:example.org", display_name: "Alex Admin", role: MemberRole.Administrator, power_level: 100 }),
      makeMember({ user_id: "@blair:matrix.org", display_name: "Blair", role: MemberRole.Member, power_level: 0 }),
      makeMember({ user_id: "@casey:example.org", display_name: "Casey", role: MemberRole.Member, power_level: 0 }),
      makeMember({ user_id: "@devon:example.org", display_name: "Devon", role: MemberRole.Member, power_level: 0 }),
      makeMember({ user_id: "@ellis:matrix.org", display_name: "Ellis", role: MemberRole.Member, power_level: 0 }),
      makeMember({ user_id: "@finley:example.org", display_name: "Finley", role: MemberRole.Member, power_level: 0 }),
    ]);
    roomBridgeMocks.getRoomModerationState.mockResolvedValue(
      makeModeration({
        banned_users: [
          makeModerationMember({
            user_id: "@mallory:evil.test",
            display_name: "Mallory",
            reason: "Spamming",
            acted_by: "@admin:example.org",
            acted_by_display_name: "Alex Admin",
          }),
        ],
      }),
    );

    await renderMembers();

    const search = container.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
    expect(search).not.toBeNull();

    // Filter by :homeserver
    await act(async () => { setInputValue(search, ":matrix.org"); });
    expect(container.textContent).toContain("Blair");
    expect(container.textContent).toContain("Ellis");
    expect(container.textContent).not.toContain("Casey");

    // Search matching only a Banned user shows empty state + cross-segment jump chip
    await act(async () => { setInputValue(search, "mallory"); });
    expect(container.textContent).toContain("No members match");
    const jumpChip = findButtonContaining("1 match in Banned — View", container)!;
    expect(jumpChip).not.toBeNull();

    await act(async () => { jumpChip.click(); });
    expect(container.querySelector('[data-slot="banned-member-row"]')?.textContent).toContain("@mallory:evil.test");
    expect(container.textContent).toContain("Reason: Spamming · Banned by Alex Admin");

    // Switch back and clear search
    await act(async () => { findButtonContaining("Members", container)!.click(); });
    const clearBtn = findButton("Clear search", container)!;
    await act(async () => { clearBtn.click(); });
    expect(search.value).toBe("");
    expect(container.textContent).toContain("Casey");
  });

  it("changes roles immediately via Role Pill, resets to users_default with null, and confirms equal-level promotion via AlertDialog", async () => {
    await renderMembers();

    // Promote Blair (0 -> 50 Moderator): immediate apply
    const blairPill = container.querySelector<HTMLButtonElement>('[aria-label="Change role for Blair"]')!;
    await act(async () => { openDropdown(blairPill); });
    await act(async () => { findMenuItem("Moderator")!.click(); });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.setRoomUserPowerLevel).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "@blair:matrix.org",
        50,
      );
    });
    expect(toastMocks.success).toHaveBeenCalledWith("Updated Blair to Moderator");

    // Demote Morgan (50 -> 0 Member / users_default): sends `null` to clean explicit users entry
    const morganPill = container.querySelector<HTMLButtonElement>('[aria-label="Change role for Morgan Mod"]')!;
    await act(async () => { openDropdown(morganPill); });
    await act(async () => { findMenuItem("Member")!.click(); });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.setRoomUserPowerLevel).toHaveBeenLastCalledWith(
        "client-1",
        "!room:example.org",
        "@mod:example.org",
        null,
      );
    });

    // Promote Blair to Administrator (100 === actor PL): opens AlertDialog with full MXID
    await act(async () => { openDropdown(blairPill); });
    await act(async () => { findMenuItem("Administrator")!.click(); });

    const alertDialog = document.querySelector('[role="alertdialog"]')!;
    expect(alertDialog).not.toBeNull();
    expect(alertDialog.textContent).toContain("matches your own power level");
    expect(alertDialog.textContent).toContain("@blair:matrix.org");

    await act(async () => { findButton("Apply role", alertDialog)!.click(); });
    await vi.waitFor(() => {
      expect(roomBridgeMocks.setRoomUserPowerLevel).toHaveBeenLastCalledWith(
        "client-1",
        "!room:example.org",
        "@blair:matrix.org",
        100,
      );
    });
  });

  it("uses risk-based Mute (direct + Undo toast for regular members, AlertDialog for elevated roles) and respects announcement rooms", async () => {
    await renderMembers();

    // Regular member Blair: mutes immediately via ⋯ menu with Undo toast
    const blairMenu = container.querySelector<HTMLButtonElement>('[aria-label="Actions for Blair"]')!;
    await act(async () => { openDropdown(blairMenu); });
    await act(async () => { findMenuItem("Mute in this room")!.click(); });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.muteRoomUser).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "@blair:matrix.org",
      );
    });

    const toastCall = toastMocks.success.mock.calls.find((call) => call[0] === "Muted Blair");
    expect(toastCall).toBeDefined();
    expect(toastCall?.[1]?.action?.label).toBe("Undo");

    // Clicking Undo invokes unmuteRoomUser
    await act(async () => {
      toastCall?.[1]?.action?.onClick();
    });
    await vi.waitFor(() => {
      expect(roomBridgeMocks.unmuteRoomUser).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "@blair:matrix.org",
      );
    });

    // Elevated member Morgan (Moderator, PL 50 > users_default 0): opens warning AlertDialog with full MXID
    const morganMenu = container.querySelector<HTMLButtonElement>('[aria-label="Actions for Morgan Mod"]')!;
    await act(async () => { openDropdown(morganMenu); });
    await act(async () => { findMenuItem("Mute in this room")!.click(); });

    const alertDialog = document.querySelector('[role="alertdialog"]')!;
    expect(alertDialog).not.toBeNull();
    expect(alertDialog.textContent).toContain("will also remove their Moderator role");
    expect(alertDialog.textContent).toContain("@mod:example.org");

    await act(async () => { findButton("Mute member", alertDialog)!.click(); });
    await vi.waitFor(() => {
      expect(roomBridgeMocks.muteRoomUser).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "@mod:example.org",
      );
    });
  });

  it("hides redundant Mute in announcement rooms and never displays Level -1", async () => {
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValue(
      makePowerLevels({
        defaults: {
          ban: 50,
          events_default: 50,
          invite: 0,
          kick: 50,
          notifications_room: 50,
          redact: 50,
          state_default: 50,
          users_default: 0,
        },
      }),
    );
    roomBridgeMocks.getRoomModerationState.mockResolvedValue(
      makeModeration({
        message_send_power_level: 50,
        muted_users: [
          makeModerationMember({
            user_id: "@blair:matrix.org",
            display_name: "Blair",
            power_level: -1,
            can_unmute: true,
          }),
        ],
      }),
    );
    roomBridgeMocks.getRoomMembers.mockResolvedValue([
      makeMember({ user_id: "@admin:example.org", display_name: "Alex Admin", role: MemberRole.Administrator, power_level: 100 }),
      makeMember({ user_id: "@blair:matrix.org", display_name: "Blair", role: MemberRole.Member, power_level: -1 }),
      makeMember({ user_id: "@casey:matrix.org", display_name: "Casey", role: MemberRole.Member, power_level: 0 }),
    ]);

    await renderMembers();

    // Never show "Level -1"
    expect(container.textContent).not.toContain("Level -1");
    expect(container.textContent).not.toContain("Power -1");

    // Casey (PL 0 < message_send_power_level 50) already cannot send messages -> no Mute action
    const caseyMenu = container.querySelector<HTMLButtonElement>('[aria-label="Actions for Casey"]')!;
    await act(async () => { openDropdown(caseyMenu); });
    expect(findMenuItem("Mute in this room")).toBeNull();

    // Muted segment explains announcement-room unmute effect plainly
    await act(async () => { findButtonContaining("Muted", container)!.click(); });
    expect(container.textContent).toContain("Unmuting grants permission to send messages");
    expect(container.textContent).not.toContain("Power -1");
  });

  it("handles Kick, Ban, Invited revoke/ban, and Unban via dialogs with zero window.prompt/confirm", async () => {
    const promptSpy = vi.fn(() => {
      throw new Error("window.prompt must never be called");
    });
    const confirmSpy = vi.fn(() => {
      throw new Error("window.confirm must never be called");
    });
    vi.stubGlobal("prompt", promptSpy);
    vi.stubGlobal("confirm", confirmSpy);

    roomBridgeMocks.getRoomMembers.mockResolvedValue([
      makeMember({ user_id: "@admin:example.org", display_name: "Alex Admin", role: MemberRole.Administrator, power_level: 100 }),
      makeMember({ user_id: "@blair:matrix.org", display_name: "Blair", role: MemberRole.Member, power_level: 0 }),
      makeMember({ user_id: "@invited:example.org", display_name: "Ivy Invited", role: MemberRole.Member, power_level: 0, membership: "Invited" }),
    ]);
    roomBridgeMocks.getRoomModerationState.mockResolvedValue(
      makeModeration({
        banned_users: [
          makeModerationMember({
            user_id: "@banned:example.org",
            display_name: "Ben Banned",
            reason: null,
            acted_by: null,
            can_unban: true,
          }),
        ],
      }),
    );

    await renderMembers();

    // Kick Blair with reason via Dialog
    const blairMenu = container.querySelector<HTMLButtonElement>('[aria-label="Actions for Blair"]')!;
    await act(async () => { openDropdown(blairMenu); });
    await act(async () => { findMenuItem("Remove from room")!.click(); });

    const kickDialog = document.querySelector('[role="dialog"]')!;
    expect(kickDialog.textContent).toContain("@blair:matrix.org");
    expect(kickDialog.textContent).toContain("They can rejoin if invited");
    const kickReason = kickDialog.querySelector<HTMLInputElement>("#moderation-kick-reason")!;
    await act(async () => { setInputValue(kickReason, "Off topic"); });
    await act(async () => { findButton("Remove", kickDialog)!.click(); });
    await vi.waitFor(() => {
      expect(roomBridgeMocks.kickRoomUser).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "@blair:matrix.org",
        "Off topic",
      );
    });

    // Ban Blair via right-click ContextMenu
    const blairRow = container.querySelector<HTMLElement>('[data-user-id="@blair:matrix.org"]')!;
    await act(async () => {
      blairRow.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    });
    await act(async () => { findMenuItem("Ban from room")!.click(); });

    const banDialog = document.querySelector('[role="dialog"]')!;
    expect(banDialog.textContent).toContain("@blair:matrix.org");
    const banReason = banDialog.querySelector<HTMLInputElement>("#moderation-ban-reason")!;
    await act(async () => { setInputValue(banReason, "Abuse"); });
    await act(async () => { findButton("Ban member", banDialog)!.click(); });
    await vi.waitFor(() => {
      expect(roomBridgeMocks.banRoomUser).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "@blair:matrix.org",
        "Abuse",
      );
    });

    // Invited segment: inline Revoke invite (uses kickRoomUser) & no Mute/Role Pill
    await act(async () => { findButtonContaining("Invited", container)!.click(); });
    const inviteRow = container.querySelector<HTMLElement>('[data-slot="invited-member-row"]')!;
    expect(inviteRow.textContent).toContain("Ivy Invited");
    expect(inviteRow.querySelector('[data-slot="member-role-pill"]')).toBeNull();
    await act(async () => { findButton("Revoke invite", inviteRow)!.click(); });
    const revokeDialog = document.querySelector('[role="dialog"]')!;
    expect(revokeDialog.textContent).toContain("@invited:example.org");
    await act(async () => { findButton("Revoke invite", revokeDialog)!.click(); });
    await vi.waitFor(() => {
      expect(roomBridgeMocks.kickRoomUser).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "@invited:example.org",
        null,
      );
    });

    // Banned segment: omits "No ban reason recorded.", opens Unban AlertDialog (no window.confirm)
    await act(async () => { findButtonContaining("Banned", container)!.click(); });
    const bannedRow = container.querySelector<HTMLElement>('[data-slot="banned-member-row"]')!;
    expect(bannedRow.textContent).not.toContain("No ban reason recorded");
    await act(async () => { findButton("Unban", bannedRow)!.click(); });

    const unbanDialog = document.querySelector('[role="alertdialog"]')!;
    expect(unbanDialog.textContent).toContain("@banned:example.org");
    await act(async () => { findButton("Unban", unbanDialog)!.click(); });
    await vi.waitFor(() => {
      expect(roomBridgeMocks.unbanRoomUser).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "@banned:example.org",
      );
    });

    expect(promptSpy).not.toHaveBeenCalled();
    expect(confirmSpy).not.toHaveBeenCalled();
  });

  it("shows Access Requests jump banner and scrolls smoothly to the access-requests section", async () => {
    const targetSection = document.createElement("section");
    targetSection.dataset.settingsSectionId = "access-requests";
    const scrollIntoView = vi.fn();
    targetSection.scrollIntoView = scrollIntoView;
    document.body.appendChild(targetSection);

    try {
      await renderMembers({ pendingAccessRequestCount: 2 });
      const banner = container.querySelector('[data-slot="access-requests-banner"]');
      expect(banner?.textContent).toContain("2 people waiting to join");

      await act(async () => {
        findButtonContaining("Review requests", banner!)!.click();
      });
      expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: "start" }));
    } finally {
      targetSection.remove();
    }
  });

  it("supports opt-in Bulk Select mode with Shift+Click range, v12 Creator exclusion, sequential execution, and partial failure retention", async () => {
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValue(
      makePowerLevels({ creator_user_ids: ["@creator:example.org"] }),
    );
    roomBridgeMocks.getRoomMembers.mockResolvedValue([
      makeMember({ user_id: "@creator:example.org", display_name: "Founder", role: MemberRole.Administrator, power_level: null, is_creator: true }),
      makeMember({ user_id: "@admin:example.org", display_name: "Alex Admin", role: MemberRole.Administrator, power_level: 100 }),
      makeMember({ user_id: "@alice:example.org", display_name: "Alice", role: MemberRole.Member, power_level: 0 }),
      makeMember({ user_id: "@bob:example.org", display_name: "Bob", role: MemberRole.Member, power_level: 0 }),
      makeMember({ user_id: "@carol:example.org", display_name: "Carol", role: MemberRole.Member, power_level: 0 }),
    ]);

    let inFlight = 0;
    let maxInFlight = 0;
    roomBridgeMocks.kickRoomUser.mockImplementation(async (_clientId, _roomId, userId) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      if (userId === "@bob:example.org") {
        throw new Error("M_LIMIT_EXCEEDED");
      }
    });

    await renderMembers();

    // Checkbox-free by default
    expect(container.querySelector('[role="checkbox"]')).toBeNull();

    // Enter opt-in Select mode
    await act(async () => { findButton("Select", container)!.click(); });

    // Creator & self checkboxes are disabled
    const creatorCb = container.querySelector<HTMLButtonElement>('[aria-label="Select Founder"]')!;
    const selfCb = container.querySelector<HTMLButtonElement>('[aria-label="Select Alex Admin"]')!;
    expect(creatorCb.disabled).toBe(true);
    expect(selfCb.disabled).toBe(true);

    // Click Alice, then Shift+Click Carol to range-select Alice, Bob, Carol
    const aliceCb = container.querySelector<HTMLButtonElement>('[aria-label="Select Alice"]')!;
    const carolCb = container.querySelector<HTMLButtonElement>('[aria-label="Select Carol"]')!;
    await act(async () => { aliceCb.click(); });
    await act(async () => {
      carolCb.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    });

    const bulkBar = container.querySelector('[data-slot="members-bulk-bar"]')!;
    expect(bulkBar.textContent).toContain("3 selected");

    // Open bulk Remove dialog and confirm
    await act(async () => { findButton("Remove", bulkBar)!.click(); });
    const bulkDialog = document.querySelector('[role="dialog"]')!;
    expect(bulkDialog.textContent).toContain("@alice:example.org");
    expect(bulkDialog.textContent).toContain("@bob:example.org");
    expect(bulkDialog.textContent).toContain("@carol:example.org");

    await act(async () => { findButton("Remove selected", bulkDialog)!.click(); });

    await vi.waitFor(() => {
      expect(toastMocks.warning).toHaveBeenCalledWith("Removed 2 of 3 people (1 failed)");
    });

    // Strictly sequential (concurrency never > 1)
    expect(maxInFlight).toBe(1);
    expect(roomBridgeMocks.kickRoomUser).toHaveBeenCalledTimes(3);

    // Succeeded IDs cleared; ONLY failed @bob:example.org remains selected for retry
    expect(container.querySelector('[data-slot="members-bulk-bar"]')?.textContent).toContain("1 selected");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("@bob:example.org: M_LIMIT_EXCEEDED");
  });

  it("keeps RoomPeopleProvider non-blocking during background refresh and preserves previous state on refresh failure", async () => {
    await renderMembers();
    expect(container.textContent).toContain("Blair");

    // Trigger a slow failing background refresh via Refresh button
    let rejectLevels!: (err: Error) => void;
    roomBridgeMocks.getRoomPowerLevels.mockImplementationOnce(
      () => new Promise((_resolve, reject) => { rejectLevels = reject; }),
    );
    roomBridgeMocks.getRoomModerationState.mockRejectedValueOnce(new Error("Temporary network hiccup"));

    const refreshBtn = container.querySelector<HTMLButtonElement>(
      '[aria-label="Refresh members and permissions"]',
    )!;
    await act(async () => { refreshBtn.click(); });

    // During background refresh, controls are NOT frozen: we can still open Role Pill & change role!
    const blairPill = container.querySelector<HTMLButtonElement>('[aria-label="Change role for Blair"]')!;
    expect(blairPill.disabled).toBe(false);

    // Reject background refresh: previous levels & members remain visible alongside Retry banner
    await act(async () => { rejectLevels(new Error("Power levels timed out")); });
    await vi.waitFor(() => {
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("Power levels timed out");
    });
    expect(container.textContent).toContain("Blair");
    expect(container.querySelector('[aria-label="Change role for Blair"]')).not.toBeNull();
    expect(findButton("Retry", container)).not.toBeNull();
  });

  it("enforces Matrix Space rules: hides Mute, shows Restricted recovery for legacy muted entries, uses spaceBridge kick/ban/unban and Space scope copy", async () => {
    spaceBridgeMocks.getSpaceModerationState.mockResolvedValue(
      makeModeration({
        muted_users: [
          makeModerationMember({
            user_id: "@legacy:example.org",
            display_name: "Legacy Muted",
            can_unmute: true,
          }),
        ],
      }),
    );

    await renderMembers({ kind: "space" });

    // Space Role Pill menu displays Space-only scope note
    const blairPill = container.querySelector<HTMLButtonElement>('[aria-label="Change role for Blair"]')!;
    await act(async () => { openDropdown(blairPill); });
    expect(document.body.textContent).toContain("Changes role in this space only");

    // Close role menu & open ⋯ actions menu: Mute is HIDDEN on Spaces; Remove/Ban use space copy
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    const blairMenu = container.querySelector<HTMLButtonElement>('[aria-label="Actions for Blair"]')!;
    await act(async () => { openDropdown(blairMenu); });
    expect(findMenuItem("Mute in this room")).toBeNull();
    expect(findMenuItem("Remove from space")).not.toBeNull();
    expect(findMenuItem("Ban from space")).not.toBeNull();

    // Kick via spaceBridge.kickSpaceUser with Space-specific scope copy
    await act(async () => { findMenuItem("Remove from space")!.click(); });
    const kickDialog = document.querySelector('[role="dialog"]')!;
    expect(kickDialog.textContent).toContain("This removes them from this space only");
    expect(kickDialog.textContent).toContain("remain in rooms they already joined");
    await act(async () => { findButton("Remove", kickDialog)!.click(); });
    await vi.waitFor(() => {
      expect(spaceBridgeMocks.kickSpaceUser).toHaveBeenCalledWith(
        "client-1",
        "!space:example.org",
        "@blair:matrix.org",
        null,
      );
    });
    expect(roomBridgeMocks.kickRoomUser).not.toHaveBeenCalled();

    // Ban via spaceBridge.banSpaceUser with Space-specific scope copy
    await act(async () => { openDropdown(blairMenu); });
    await act(async () => { findMenuItem("Ban from space")!.click(); });
    const banDialog = document.querySelector('[role="dialog"]')!;
    expect(banDialog.textContent).toContain("This bans them from this space only");
    await act(async () => { findButton("Ban member", banDialog)!.click(); });
    await vi.waitFor(() => {
      expect(spaceBridgeMocks.banSpaceUser).toHaveBeenCalledWith(
        "client-1",
        "!space:example.org",
        "@blair:matrix.org",
        null,
      );
    });
    expect(roomBridgeMocks.banRoomUser).not.toHaveBeenCalled();

    // Legacy muted entries on Space appear under "Restricted" recovery tab with Restore CTA
    const restrictedTab = findButtonContaining("Restricted", container)!;
    expect(restrictedTab).not.toBeNull();
    await act(async () => { restrictedTab.click(); });
    await act(async () => { findButton("Restore", container)!.click(); });
    await vi.waitFor(() => {
      expect(spaceBridgeMocks.unmuteSpaceUser).toHaveBeenCalledWith(
        "client-1",
        "!space:example.org",
        "@legacy:example.org",
      );
    });

    // Clicking identity on Space opens UserInfoPopover with kind: "space"
    await act(async () => { findButtonContaining("Members", container)!.click(); });
    await act(async () => { findButton("View profile for Blair", container)!.click(); });
    expect(openPopoverMock).toHaveBeenCalledWith(
      "@blair:matrix.org",
      "client-1",
      expect.any(DOMRect),
      expect.objectContaining({
        roomId: "!space:example.org",
        kind: "space",
      }),
    );
  });

  it("renders Restricted (never Level -1) for Space legacy-muted joined members and uses Restore copy in bulk", async () => {
    const legacyMuted = makeMember({
      user_id: "@legacy:example.org",
      display_name: "Legacy Muted",
      power_level: -1,
    });
    spaceBridgeMocks.getSpaceMembers.mockResolvedValue([
      makeMember({ user_id: "@admin:example.org", display_name: "Alex Admin", role: MemberRole.Administrator, power_level: 100 }),
      legacyMuted,
      makeMember({ user_id: "@legacy2:example.org", display_name: "Legacy Two", power_level: -1 }),
    ]);
    spaceBridgeMocks.getSpaceModerationState.mockResolvedValue(
      makeModeration({
        muted_users: [
          makeModerationMember({ user_id: "@legacy:example.org", display_name: "Legacy Muted", can_unmute: true }),
          makeModerationMember({ user_id: "@legacy2:example.org", display_name: "Legacy Two", can_unmute: true }),
        ],
      }),
    );

    await renderMembers({ kind: "space" });

    // In Members tab, Space legacy-muted row shows Restricted and never raw "Level -1".
    const legacyRow = container.querySelector<HTMLElement>('[data-user-id="@legacy:example.org"]')!;
    expect(legacyRow.textContent).toContain("Restricted");
    expect(legacyRow.textContent).not.toContain("Level -1");

    // In Restricted tab, bulk restore uses Space-specific copy and never "Unmuted".
    await act(async () => { findButtonContaining("Restricted", container)!.click(); });
    await act(async () => { findButton("Select", container)!.click(); });
    await act(async () => { findButtonContaining("Select all shown", container)!.click(); });
    const bulkBar = container.querySelector<HTMLElement>('[data-slot="members-bulk-bar"]')!;
    await act(async () => { findButton("Restore", bulkBar)!.click(); });

    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.textContent).toContain("Restore 2 restricted people?");
    expect(dialog.textContent).toContain("default space member role");
    expect(dialog.textContent).not.toContain("This room restricts posting");

    await act(async () => { findButton("Restore selected", dialog)!.click(); });
    await vi.waitFor(() => {
      expect(spaceBridgeMocks.unmuteSpaceUser).toHaveBeenCalledTimes(2);
    });
    expect(toastMocks.success).toHaveBeenCalledWith("Restored 2 people");
  });

  it("preserves bulk dialog reason & role choice across background RoomUpdated refreshes and requires explicit role selection", async () => {
    vi.useFakeTimers();
    try {
      await renderMembers();
      await act(async () => { findButton("Select", container)!.click(); });
      await act(async () => { findButtonContaining("Select all shown", container)!.click(); });

      // Bulk role dialog starts unselected (does NOT default to equal-level Administrator).
      await act(async () => { findButton("Change role", container)!.click(); });
      const roleDialog = document.querySelector('[role="dialog"]')!;
      const applyBtn = findButton("Apply role", roleDialog)!;
      expect(applyBtn.disabled).toBe(true);

      const modRadio = roleDialog.querySelector<HTMLButtonElement>('[role="radio"][aria-label="Moderator"]')!;
      await act(async () => { modRadio.click(); });
      expect(modRadio.getAttribute("data-state")).toBe("checked");
      expect(applyBtn.disabled).toBe(false);

      // Fire background RoomUpdated and let debounce + refresh settle.
      await act(async () => {
        for (const listener of subscribers) {
          listener({
            domain: "RoomUpdated",
            payload: { client_id: "client-1", room_id: "!room:example.org" },
          });
        }
        await vi.advanceTimersByTimeAsync(350);
      });

      // Moderator must remain checked; must NOT reset to Administrator.
      expect(modRadio.getAttribute("data-state")).toBe("checked");
      await act(async () => { findButton("Cancel", roleDialog)!.click(); });

      // Bulk kick dialog preserves typed reason across background RoomUpdated.
      const bulkBar = container.querySelector<HTMLElement>('[data-slot="members-bulk-bar"]')!;
      await act(async () => { findButton("Remove", bulkBar)!.click(); });
      const kickDialog = document.querySelector('[role="dialog"]')!;
      const reasonInput = kickDialog.querySelector<HTMLInputElement>("#bulk-kick-reason")!;
      await act(async () => { setInputValue(reasonInput, "Cleanup spam wave"); });

      await act(async () => {
        for (const listener of subscribers) {
          listener({
            domain: "RoomUpdated",
            payload: { client_id: "client-1", room_id: "!room:example.org" },
          });
        }
        await vi.advanceTimersByTimeAsync(350);
      });

      expect(reasonInput.value).toBe("Cleanup spam wave");
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels remaining sequential bulk mutations when unmounted mid-batch", async () => {
    let resolveFirst!: () => void;
    const firstKick = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    roomBridgeMocks.kickRoomUser
      .mockReturnValueOnce(firstKick)
      .mockResolvedValue(undefined);

    await renderMembers();
    await act(async () => { findButton("Select", container)!.click(); });
    await act(async () => { findButtonContaining("Select all shown", container)!.click(); });
    await act(async () => { findButton("Remove", container)!.click(); });

    const dialog = document.querySelector('[role="dialog"]')!;
    act(() => { findButton("Remove selected", dialog)!.click(); });
    await vi.waitFor(() => {
      expect(roomBridgeMocks.kickRoomUser).toHaveBeenCalledTimes(1);
    });

    act(() => { root.unmount(); });
    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });

    expect(roomBridgeMocks.kickRoomUser).toHaveBeenCalledTimes(1);
    root = createRoot(container);
  });

  it("handles announcement-room unmute permissions & confirmation and counts only joined muted members in Role filter", async () => {
    const mutedJoined = makeMember({ user_id: "@blair:matrix.org", display_name: "Blair", power_level: -1 });
    roomBridgeMocks.getRoomMembers.mockResolvedValue([
      makeMember({ user_id: "@mod:example.org", display_name: "Mod", role: MemberRole.Moderator, power_level: 50 }),
      mutedJoined,
      makeMember({ user_id: "@casey:other.org", display_name: "Casey", power_level: 0 }),
    ]);
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValue(
      makePowerLevels({
        current_user_id: "@mod:example.org",
        current_user_power_level: 50,
        can_edit: true,
        defaults: {
          users_default: 0,
          events_default: 75,
          state_default: 50,
          invite: 0,
          kick: 50,
          ban: 50,
          redact: 50,
          notifications_room: 50,
        },
        users: [
          { user_id: "@mod:example.org", display_name: "Mod", avatar_url: null, power_level: 50, can_edit: false },
          { user_id: "@blair:matrix.org", display_name: "Blair", avatar_url: null, power_level: -1, can_edit: true },
        ],
      }),
    );
    roomBridgeMocks.getRoomModerationState.mockResolvedValue(
      makeModeration({
        message_send_power_level: 75,
        current_user_power_level: 50,
        muted_users: [
          makeModerationMember({ user_id: "@blair:matrix.org", display_name: "Blair", can_unmute: false }),
          makeModerationMember({ user_id: "@departed:other.org", display_name: "Departed", can_unmute: false }),
        ],
      }),
    );

    await renderMembers();

    // Role filter Muted option must show (1) joined muted member, NOT (2) including departed users.
    const roleFilterTrigger = container.querySelector<HTMLButtonElement>('[aria-label="Filter by role"]')!;
    await act(async () => {
      roleFilterTrigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    const mutedOption = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]'))
      .find((item) => item.textContent?.includes("Muted"));
    expect(mutedOption?.textContent).toBe("Muted (1)");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // Mod (PL 50) < send threshold (PL 75): Unmute must NOT be offered in ActiveMemberRow menu.
    const blairMenu = container.querySelector<HTMLButtonElement>('[aria-label="Actions for Blair"]')!;
    await act(async () => { openDropdown(blairMenu); });
    expect(findMenuItem("Unmute")).toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });

    // Now remount as Admin (PL 100 >= send threshold 75): Unmute opens announcement confirmation dialog.
    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    roomBridgeMocks.getRoomMembers.mockResolvedValue([
      makeMember({ user_id: "@admin:example.org", display_name: "Alex Admin", role: MemberRole.Administrator, power_level: 100 }),
      mutedJoined,
      makeMember({ user_id: "@casey:other.org", display_name: "Casey", power_level: 0 }),
    ]);
    roomBridgeMocks.getRoomPowerLevels.mockResolvedValue(
      makePowerLevels({
        defaults: {
          users_default: 0,
          events_default: 75,
          state_default: 50,
          invite: 0,
          kick: 50,
          ban: 50,
          redact: 50,
          notifications_room: 50,
        },
      }),
    );
    roomBridgeMocks.getRoomModerationState.mockResolvedValue(
      makeModeration({
        message_send_power_level: 75,
        muted_users: [
          makeModerationMember({ user_id: "@blair:matrix.org", display_name: "Blair", can_unmute: true }),
          makeModerationMember({ user_id: "@departed:other.org", display_name: "Departed", can_unmute: true }),
        ],
      }),
    );

    await renderMembers();

    const blairMenuAdmin = container.querySelector<HTMLButtonElement>('[aria-label="Actions for Blair"]')!;
    await act(async () => { openDropdown(blairMenuAdmin); });
    await act(async () => { findMenuItem("Unmute")!.click(); });

    const confirmDialog = document.querySelector('[role="alertdialog"]')!;
    expect(confirmDialog).not.toBeNull();
    expect(confirmDialog.textContent).toContain("restricts posting by default");
    expect(confirmDialog.textContent).toContain("@blair:matrix.org");
    expect(roomBridgeMocks.unmuteRoomUser).not.toHaveBeenCalled();

    await act(async () => { findButton("Unmute", confirmDialog)!.click(); });
    await vi.waitFor(() => {
      expect(roomBridgeMocks.unmuteRoomUser).toHaveBeenCalledWith(
        "client-1",
        "!room:example.org",
        "@blair:matrix.org",
      );
    });
  });

  it("refreshes after queued member actions drain when an earlier write succeeded and a later write failed", async () => {
    let resolveFirst!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    roomBridgeMocks.muteRoomUser
      .mockReturnValueOnce(firstWrite)
      .mockRejectedValueOnce(new Error("M_FORBIDDEN"));

    roomBridgeMocks.getRoomMembers.mockResolvedValue([
      makeMember({ user_id: "@admin:example.org", display_name: "Alex Admin", role: MemberRole.Administrator, power_level: 100 }),
      makeMember({ user_id: "@blair:matrix.org", display_name: "Blair", power_level: 0 }),
      makeMember({ user_id: "@casey:other.org", display_name: "Casey", power_level: 0 }),
    ]);
    await renderMembers();
    const initialMemberFetches = roomBridgeMocks.getRoomMembers.mock.calls.length;

    const blairMenu = container.querySelector<HTMLButtonElement>('[aria-label="Actions for Blair"]')!;
    await act(async () => { openDropdown(blairMenu); });
    act(() => { findMenuItem("Mute in this room")!.click(); });

    const caseyMenu = container.querySelector<HTMLButtonElement>('[aria-label="Actions for Casey"]')!;
    await act(async () => { openDropdown(caseyMenu); });
    act(() => { findMenuItem("Mute in this room")!.click(); });

    await act(async () => {
      resolveFirst();
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(roomBridgeMocks.getRoomMembers.mock.calls.length).toBeGreaterThan(initialMemberFetches);
    });
  });

  it("preserves trigger focus on dialog Cancel and focuses the adjacent row after removal", async () => {
    const dave = makeMember({ user_id: "@dave:example.org", display_name: "Dave", power_level: 0 });
    const membersList = [
      makeMember({ user_id: "@admin:example.org", display_name: "Alex Admin", role: MemberRole.Administrator, power_level: 100 }),
      makeMember({ user_id: "@blair:matrix.org", display_name: "Blair", power_level: 0 }),
      makeMember({ user_id: "@casey:other.org", display_name: "Casey", power_level: 0 }),
      dave,
    ];
    roomBridgeMocks.getRoomMembers.mockResolvedValue(membersList);

    await renderMembers();

    // Open Kick dialog for Blair and click Cancel: must restore focus to trigger, NOT jump to "Invite people".
    const blairMenu = container.querySelector<HTMLButtonElement>('[aria-label="Actions for Blair"]')!;
    blairMenu.focus();
    await act(async () => { openDropdown(blairMenu); });
    await act(async () => { findMenuItem("Remove from room")!.click(); });
    const cancelDialog = document.querySelector('[role="dialog"]')!;
    await act(async () => { findButton("Cancel", cancelDialog)!.click(); });
    await vi.waitFor(() => {
      expect(document.activeElement).toBe(blairMenu);
    });
    expect(document.activeElement).not.toBe(findButton("Invite people", container));

    // Confirm Kick for Blair while onPermissionsChanged lags behind getRoomMembers refresh:
    // focus must still move to adjacent row Casey (not row 0 Alex Admin).
    reloadPermissions.mockImplementation(
      () => new Promise<void>((resolve) => {
        setTimeout(resolve, 15);
      }),
    );
    roomBridgeMocks.kickRoomUser.mockImplementation(async () => {
      roomBridgeMocks.getRoomMembers.mockResolvedValue(
        membersList.filter((m) => m.user_id !== "@blair:matrix.org"),
      );
    });
    await act(async () => { openDropdown(blairMenu); });
    await act(async () => { findMenuItem("Remove from room")!.click(); });
    const confirmDialog = document.querySelector('[role="dialog"]')!;
    await act(async () => { findButton("Remove", confirmDialog)!.click(); });

    await vi.waitFor(() => {
      expect(document.activeElement?.getAttribute("aria-label")).toBe("View profile for Casey");
    });
  });

  it("gives virtualized VList a definite inline height when member rows exceed the virtualization threshold", async () => {
    const manyMembers: MemberInfo[] = Array.from({ length: 12 }, (_, index) =>
      makeMember({
        user_id: `@member${index + 1}:example.org`,
        display_name: `Member ${index + 1}`,
        role: index === 0 ? MemberRole.Administrator : MemberRole.Member,
        power_level: index === 0 ? 100 : 0,
      }),
    );
    roomBridgeMocks.getRoomMembers.mockResolvedValue(manyMembers);

    await renderMembers();

    expect(container.querySelector('ul[role="list"]')).toBeNull();
    const virtualList = container.querySelector<HTMLElement>(
      'div[role="list"][aria-label="Members"][data-scroll-instant]',
    );
    expect(virtualList).not.toBeNull();
    // virtua applies inline `contain: strict` and defaults to `height: 100%`, which collapses
    // to 0px inside an auto-height card unless overridden with a definite inline height.
    expect(virtualList!.style.contain).toBe("strict");
    expect(virtualList!.style.height).toBe("34rem");
    expect(virtualList!.style.maxHeight).toBe("56vh");
    expect(virtualList!.style.height).not.toBe("100%");
    expect(virtualList!.style.overscrollBehavior).toBe("contain");
    expect(container.textContent).toContain("Showing 12 of 12 members");
  });
});
