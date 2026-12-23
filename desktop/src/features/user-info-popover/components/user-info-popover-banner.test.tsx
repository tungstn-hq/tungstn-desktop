// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AvatarMotionPolicyProvider } from "@/components/avatar-motion";
import { profileCache } from "@/features/profile";
import { UserInfoPopover } from "./user-info-popover";

const profileMocks = vi.hoisted(() => ({
  getUserProfile: vi.fn(),
}));

vi.mock("@/core/bridge/profile", () => ({
  getUserProfile: profileMocks.getUserProfile,
}));

vi.mock("@/core/bridge/rooms", () => ({
  getRoomMembers: vi.fn().mockResolvedValue([]),
  getRoomPowerLevels: vi.fn().mockResolvedValue(null),
  getRoomPowerLevelTags: vi.fn().mockResolvedValue({ tags: [], source: "default", event_type: null }),
}));

vi.mock("@/core/bridge/verification", () => ({
  getIgnoredDeviceTrustOverrides: vi.fn().mockResolvedValue([]),
  getUserIdentityVerificationState: vi.fn().mockResolvedValue("unknown"),
  resetIgnoredDeviceTrust: vi.fn().mockResolvedValue(undefined),
}));

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

describe("UserInfoPopover banner rendering", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    profileCache.reset();
    profileMocks.getUserProfile.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders an aspect-[5/2] banner image when profile.banner_url is present", async () => {
    const aliceProfile = {
      user_id: "@alice:example.org",
      display_name: "Alice",
      avatar_url: null,
      banner_url: "mxc://example.org/banner-1",
      profile_status: null,
      profile_bio: null,
      username_style: null,
      username_style_state: "absent" as const,
      member_card_background: null,
      member_card_background_state: "absent" as const,
    };
    profileMocks.getUserProfile.mockResolvedValue(aliceProfile);
    profileCache.seed("client-1", aliceProfile);

    await act(async () => {
      root.render(
        createElement(
          AvatarMotionPolicyProvider,
          { autoplayGifs: false, windowActive: true },
          createElement(UserInfoPopover, {
            clientId: "client-1",
            userId: "@alice:example.org",
            anchorRect: new DOMRect(100, 100, 40, 40),
            onClose: vi.fn(),
          }),
        ),
      );
      await flush();
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const bannerImg = dialog?.querySelector('img[src*="mxc%3A%2F%2Fexample.org%2Fbanner-1"]') as HTMLImageElement | null;
    expect(bannerImg).not.toBeNull();
    expect(bannerImg?.src).toContain("width=640");
    expect(bannerImg?.src).toContain("height=480");
    expect(bannerImg?.src).toContain("method=scale");
    expect(dialog?.querySelector(".aspect-\\[5\\/2\\]")).not.toBeNull();
    const avatar = dialog?.querySelector('[data-slot="avatar"]');
    expect(avatar?.className).toContain("bg-popover");
    expect(avatar?.className).toContain("ring-popover");
  });

  it("keeps compact h-14 gradient header without banner img when banner_url is absent", async () => {
    const bobProfile = {
      user_id: "@bob:example.org",
      display_name: "Bob",
      avatar_url: null,
      banner_url: null,
      profile_status: null,
      profile_bio: null,
      username_style: null,
      username_style_state: "absent" as const,
      member_card_background: null,
      member_card_background_state: "absent" as const,
    };
    profileMocks.getUserProfile.mockResolvedValue(bobProfile);
    profileCache.seed("client-1", bobProfile);

    await act(async () => {
      root.render(
        createElement(
          AvatarMotionPolicyProvider,
          { autoplayGifs: false, windowActive: true },
          createElement(UserInfoPopover, {
            clientId: "client-1",
            userId: "@bob:example.org",
            anchorRect: new DOMRect(100, 100, 40, 40),
            onClose: vi.fn(),
          }),
        ),
      );
      await flush();
    });

    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.querySelector(".h-14")).not.toBeNull();
    expect(dialog?.querySelector(".aspect-\\[5\\/2\\]")).toBeNull();
  });
});
