// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  powerLevelTagBadgeStyle,
  resetRoomPowerLevelTagsCache,
} from "@/features/room-members";
import { avatarCache, avatarCacheUrl } from "@/shared/avatar-cache";
import { UserInfoPopover } from "./user-info-popover";

const mocks = vi.hoisted(() => ({
  getUserProfile: vi.fn(),
  getRoomMembers: vi.fn(),
  getSpaceMembers: vi.fn(),
  getRoomPowerLevels: vi.fn(),
  getRoomPowerLevelTags: vi.fn(),
  getIgnoredDeviceTrustOverrides: vi.fn(),
  getUserIdentityVerificationState: vi.fn(),
  requestUserVerification: vi.fn(),
  roomStoreState: {
    activeRoomId: null as string | null,
    rooms: [] as Array<{ room_id: string }>,
  },
}));

vi.mock("@/core/bridge/profile", () => ({
  getUserProfile: mocks.getUserProfile,
}));

vi.mock("@/core/bridge/rooms", () => ({
  getRoomMembers: mocks.getRoomMembers,
  getRoomPowerLevels: mocks.getRoomPowerLevels,
  getRoomPowerLevelTags: mocks.getRoomPowerLevelTags,
}));

vi.mock("@/core/bridge/spaces", () => ({
  getSpaceMembers: mocks.getSpaceMembers,
}));

vi.mock("@/core/bridge/verification", () => ({
  getIgnoredDeviceTrustOverrides: mocks.getIgnoredDeviceTrustOverrides,
  getUserIdentityVerificationState: mocks.getUserIdentityVerificationState,
  resetIgnoredDeviceTrust: vi.fn(),
}));

vi.mock("@/features/verification", () => ({
  useVerificationStore: <T,>(
    selector: (state: {
      requestUserVerification: typeof mocks.requestUserVerification;
    }) => T,
  ) => selector({ requestUserVerification: mocks.requestUserVerification }),
}));

vi.mock("@/stores/client-store", () => ({
  useClientStore: Object.assign(<T,>(
    selector: (state: { myProfile: { user_id: string } }) => T,
  ) => selector({ myProfile: { user_id: "@alice:example.org" } }), { getState: () => ({ activeClientId: "client-1" }), subscribe: () => () => {} }),
}));

vi.mock("@/stores/room-store", () => ({
  useRoomStore: {
    getState: () => mocks.roomStoreState,
  },
}));

describe("UserInfoPopover verification", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetRoomPowerLevelTagsCache();
    mocks.roomStoreState.activeRoomId = null;
    mocks.roomStoreState.rooms = [];
    mocks.getUserProfile.mockReset();
    mocks.getUserProfile.mockResolvedValue({
      avatar_url: null,
      device_id: null,
      display_name: "Bob",
      profile_bio: null,
      profile_status: null,
      user_id: "@bob:example.org",
    });
    mocks.getRoomMembers.mockReset();
    mocks.getRoomMembers.mockResolvedValue([]);
    mocks.getSpaceMembers.mockReset();
    mocks.getSpaceMembers.mockResolvedValue([]);
    mocks.getRoomPowerLevels.mockReset();
    mocks.getRoomPowerLevels.mockResolvedValue(null);
    mocks.getRoomPowerLevelTags.mockReset();
    mocks.getRoomPowerLevelTags.mockResolvedValue({
      source: "None",
      tags: [],
      can_edit: false,
    });
    mocks.getIgnoredDeviceTrustOverrides.mockReset();
    mocks.getIgnoredDeviceTrustOverrides.mockResolvedValue([]);
    mocks.getUserIdentityVerificationState.mockReset();
    mocks.getUserIdentityVerificationState.mockResolvedValue("unverified");
    mocks.requestUserVerification.mockReset();
    mocks.requestUserVerification.mockResolvedValue({
      other_user_id: "@bob:example.org",
      flow_id: "FLOW",
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
    resetRoomPowerLevelTagsCache();
  });

  it("renders SDK room-member state without waiting for remote profile enrichment", async () => {
    mocks.roomStoreState.activeRoomId = "!room:example.org";
    mocks.roomStoreState.rooms = [{ room_id: "!room:example.org" }];
    mocks.getRoomMembers.mockResolvedValue([
      {
        avatar_url: "mxc://example.test/bob-avatar",
        display_name: "Bob",
        presence: "Online",
        role: "Administrator",
        user_id: "@bob:example.test",
      },
    ]);
    mocks.getUserProfile.mockReturnValue(new Promise(() => undefined));

    await act(async () => {
      root.render(createElement(UserInfoPopover, {
        userId: "@bob:example.test",
        clientId: "client",
        anchorRect: new DOMRect(20, 20, 40, 40),
        onClose: vi.fn(),
      }));
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Bob");
      expect(document.body.textContent).toContain("@bob:example.test");
      expect(document.body.textContent).toContain("Administrator");
      expect(document.body.textContent).toContain("Verify identity");
    });
    const roleBadge = document.body.querySelector<HTMLElement>('[data-slot="user-role-badge"]');
    expect(roleBadge).not.toBeNull();
    expect(roleBadge?.style.backgroundColor).toBe("");
    expect(document.body.querySelector(".animate-pulse")).toBeNull();
    expect(mocks.getUserProfile).toHaveBeenCalledWith(
      "client",
      "@bob:example.test",
    );
  });

  it("renders a custom room power-level tag name and icon when configured", async () => {
    mocks.roomStoreState.activeRoomId = "!room:example.org";
    mocks.roomStoreState.rooms = [{ room_id: "!room:example.org" }];
    mocks.getRoomMembers.mockResolvedValue([
      {
        avatar_url: null,
        display_name: "Bob",
        presence: "Online",
        role: "Member",
        power_level: 75,
        is_creator: false,
        user_id: "@bob:example.test",
      },
    ]);
    mocks.getRoomPowerLevelTags.mockResolvedValue({
      source: "Cinny",
      tags: [
        {
          level: 75,
          name: "Maintainer",
          color: "#00aa88",
          icon: { kind: "emoji", value: "🛠️" },
        },
      ],
      can_edit: false,
    });

    await act(async () => {
      root.render(createElement(UserInfoPopover, {
        userId: "@bob:example.test",
        clientId: "client",
        anchorRect: new DOMRect(20, 20, 40, 40),
        onClose: vi.fn(),
      }));
    });

    const expectedStyle = powerLevelTagBadgeStyle("#00aa88")!;
    await vi.waitFor(() => {
      const roleBadge = document.body.querySelector<HTMLElement>('[data-slot="user-role-badge"]');
      expect(roleBadge?.textContent).toContain("Maintainer");
      expect(roleBadge?.textContent).toContain("🛠️");
      expect(roleBadge?.style.backgroundColor).toBeTruthy();
      expect(roleBadge?.style.color).toBeTruthy();
      expect(roleBadge?.getAttribute("style")).toContain(
        `background-color: ${expectedStyle.backgroundColor}`,
      );
    });
  });

  it("renders the shared SDK-backed avatar presentation", async () => {
    const avatarSource = "mxc://example.org/bob-gif";
    avatarCache.markOk(avatarCacheUrl(avatarSource, {
      clientId: "client",
      size: "3xl",
      thumbnail: true,
    }));
    mocks.getUserProfile.mockResolvedValue({
      avatar_url: avatarSource,
      device_id: null,
      display_name: "Bob",
      profile_bio: null,
      profile_status: null,
      user_id: "@bob:example.org",
    });

    await act(async () => {
      root.render(createElement(UserInfoPopover, {
        userId: "@bob:example.org",
        clientId: "client",
        anchorRect: new DOMRect(20, 20, 40, 40),
        onClose: vi.fn(),
      }));
    });
    await vi.waitFor(() => {
      const avatar = document.body.querySelector<HTMLImageElement>(
        'img[alt="Bob"]',
      );
      expect(avatar?.getAttribute("src")).toContain(
        "tungstn-media-cache://thumbnail",
      );
      expect(avatar?.getAttribute("src")).toContain("animated=false");
      expect(avatar?.closest('[data-slot="avatar"]')).not.toBeNull();
    });
  });

  it("starts SDK user-identity SAS verification from another user's profile", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(createElement(UserInfoPopover, {
        userId: "@bob:example.org",
        clientId: "client",
        anchorRect: new DOMRect(20, 20, 40, 40),
        onClose,
      }));
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Verify identity");
    });
    const badge = document.body.querySelector(
      '[data-testid="user-identity-verification-badge"]',
    );
    expect(badge?.getAttribute("data-verification-state")).toBe("unverified");
    expect(badge?.querySelector("svg")?.getAttribute("class")).toContain(
      "text-muted-foreground",
    );
    const verifyButton = Array.from(document.body.querySelectorAll("button"))
      .find((button) => button.textContent === "Verify identity");

    await act(async () => { verifyButton?.click(); });

    await vi.waitFor(() => {
      expect(mocks.requestUserVerification).toHaveBeenCalledWith(
        "client",
        "@bob:example.org",
      );
      expect(onClose).toHaveBeenCalledOnce();
    });
  });

  it("shows SDK-verified identity state inline and explains it on focus", async () => {
    mocks.getUserIdentityVerificationState.mockResolvedValue("verified");

    await act(async () => {
      root.render(createElement(UserInfoPopover, {
        userId: "@bob:example.org",
        clientId: "client",
        anchorRect: new DOMRect(20, 20, 40, 40),
        onClose: vi.fn(),
      }));
    });

    const badge = await vi.waitFor(() => {
      const element = document.body.querySelector<HTMLElement>(
        '[data-testid="user-identity-verification-badge"]',
      );
      expect(element?.getAttribute("data-verification-state")).toBe("verified");
      return element!;
    });
    expect(badge.getAttribute("aria-label")).toBe("Verified");
    expect(badge.querySelector("svg")?.getAttribute("class")).toContain(
      "text-success",
    );
    expect(
      Array.from(document.body.querySelectorAll("button")).some(
        (button) => button.textContent === "Verify identity",
      ),
    ).toBe(false);

    await act(async () => {
      badge.focus();
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain(
        "Their current cross-signing identity is trusted.",
      );
    });
  });

  it("keeps an SDK verification violation distinct from an unverified identity", async () => {
    mocks.getUserIdentityVerificationState.mockResolvedValue(
      "verification_violation",
    );

    await act(async () => {
      root.render(createElement(UserInfoPopover, {
        userId: "@bob:example.org",
        clientId: "client",
        anchorRect: new DOMRect(20, 20, 40, 40),
        onClose: vi.fn(),
      }));
    });

    await vi.waitFor(() => {
      const badge = document.body.querySelector(
        '[data-testid="user-identity-verification-badge"]',
      );
      expect(badge?.getAttribute("data-verification-state")).toBe(
        "verification_violation",
      );
      expect(badge?.getAttribute("aria-label")).toBe("Identity changed");
      expect(badge?.querySelector("svg")?.getAttribute("class")).toContain(
        "text-destructive",
      );
      expect(document.body.textContent).toContain("Verify identity");
    });
  });

  it("does not present a transport failure as an SDK identity state", async () => {
    mocks.getUserIdentityVerificationState.mockRejectedValue(
      new Error("command unavailable"),
    );

    await act(async () => {
      root.render(createElement(UserInfoPopover, {
        userId: "@bob:example.org",
        clientId: "client",
        anchorRect: new DOMRect(20, 20, 40, 40),
        onClose: vi.fn(),
      }));
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Bob");
    });
    expect(
      document.body.querySelector(
        '[data-testid="user-identity-verification-badge"]',
      ),
    ).toBeNull();
    expect(document.body.textContent).not.toContain("Verification unavailable");
    expect(document.body.textContent).not.toContain("Verify identity");
  });

  it("clamps popover height to available viewport space with vertical scroll and truncates long role badges", async () => {
    const originalHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 600 });
    try {
      mocks.roomStoreState.activeRoomId = "!room:example.org";
      mocks.roomStoreState.rooms = [{ room_id: "!room:example.org" }];
      mocks.getRoomMembers.mockResolvedValue([
        {
          avatar_url: null,
          display_name: "Bob",
          presence: "Online",
          role: "Member",
          power_level: 75,
          is_creator: false,
          user_id: "@bob:example.test",
        },
      ]);
      mocks.getRoomPowerLevelTags.mockResolvedValue({
        source: "Cinny",
        tags: [
          {
            level: 75,
            name: "SuperLongCustomPowerLevelRoleNameWithoutSpaces",
            color: null,
            icon: null,
          },
        ],
        can_edit: false,
      });

      await act(async () => {
        root.render(createElement(UserInfoPopover, {
          userId: "@bob:example.test",
          clientId: "client",
          anchorRect: new DOMRect(20, 280, 40, 40),
          onClose: vi.fn(),
        }));
      });

      await vi.waitFor(() => {
        expect(document.body.querySelector('[data-slot="user-role-badge"]')?.textContent).toContain(
          "SuperLongCustomPowerLevelRoleNameWithoutSpaces",
        );
      });

      const card = document.body.querySelector<HTMLElement>('[data-slot="user-info-popover-card"]');
      expect(card).not.toBeNull();
      expect(card?.className).toContain("overflow-y-auto");
      expect(card?.className).toContain("wrap-anywhere");
      expect(card?.style.maxHeight).toBe("264px");

      const roleBadge = document.body.querySelector<HTMLElement>('[data-slot="user-role-badge"]');
      const roleRow = roleBadge?.parentElement;
      const roleLabel = roleBadge?.querySelector<HTMLElement>("span.truncate");
      expect(roleRow?.className).toContain("flex-wrap");
      expect(roleBadge?.className).toContain("max-w-full");
      expect(roleBadge?.className).toContain("min-w-0");
      expect(roleLabel?.textContent).toBe("SuperLongCustomPowerLevelRoleNameWithoutSpaces");
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: originalHeight });
    }
  });

  it("loads members from spaceBridge instead of roomBridge when opened from a Space", async () => {
    mocks.roomStoreState.activeRoomId = "!space:example.org";
    mocks.roomStoreState.rooms = [{ room_id: "!space:example.org" }];
    mocks.getUserProfile.mockReturnValue(new Promise(() => undefined));
    mocks.getSpaceMembers.mockResolvedValue([
      {
        avatar_url: null,
        display_name: "Space Admin",
        presence: "Online",
        role: "Administrator",
        power_level: 100,
        is_creator: false,
        membership: "Joined",
        user_id: "@spaceadmin:example.org",
      },
    ]);

    await act(async () => {
      root.render(createElement(UserInfoPopover, {
        userId: "@spaceadmin:example.org",
        clientId: "client-1",
        kind: "space",
        anchorRect: new DOMRect(20, 20, 40, 40),
        onClose: vi.fn(),
      }));
    });

    await vi.waitFor(() => {
      expect(document.body.textContent).toContain("Space Admin");
      expect(document.body.textContent).toContain("Administrator");
    });
    expect(mocks.getSpaceMembers).toHaveBeenCalledWith("client-1", "!space:example.org");
    expect(mocks.getRoomMembers).not.toHaveBeenCalled();
  });
});
