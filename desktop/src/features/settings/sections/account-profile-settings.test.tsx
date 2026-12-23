// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { profileCache } from "@/features/profile";
import { useClientStore } from "@/stores/client-store";
import { AccountProfileSettingsSection } from "./account-profile-settings";

const bridgeMocks = vi.hoisted(() => ({
  getMyProfile: vi.fn(),
  getProfileFieldSupport: vi.fn(),
  getUserProfile: vi.fn(),
  removeAvatar: vi.fn(),
  removeProfileBanner: vi.fn(),
}));

vi.mock("@/core/bridge/profile", async () => {
  const actual = await vi.importActual<typeof import("@/core/bridge/profile")>(
    "@/core/bridge/profile",
  );
  return {
    ...actual,
    getMyProfile: (clientId?: string | null) => bridgeMocks.getMyProfile(clientId),
    getProfileFieldSupport: (clientId: string) =>
      bridgeMocks.getProfileFieldSupport(clientId),
    getUserProfile: (clientId: string, userId: string) =>
      bridgeMocks.getUserProfile(clientId, userId),
    removeAvatar: (clientId: string) => bridgeMocks.removeAvatar(clientId),
    removeProfileBanner: (clientId: string) =>
      bridgeMocks.removeProfileBanner(clientId),
  };
});

function setControlValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = element instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  setter?.call(element, value);
  element.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("AccountProfileSettingsSection", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    profileCache.reset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);

    useClientStore.setState({
      isLoggedIn: true,
      clientIds: ["client-1"],
      activeClientId: "client-1",
      homeserverInfo: null,
      isLoading: false,
      isRestoring: false,
      hasRestored: true,
      error: null,
      myProfile: null,
    });

    bridgeMocks.getMyProfile.mockReset();
    bridgeMocks.getProfileFieldSupport.mockReset();
    bridgeMocks.getUserProfile.mockReset();
    bridgeMocks.removeAvatar.mockReset();
    bridgeMocks.removeProfileBanner.mockReset();
    const defaultProfile = {
      user_id: "@alice:example.com",
      device_id: "DEVICE1",
      display_name: "Alice",
      avatar_url: null,
      banner_url: null,
      profile_status: "Online",
      profile_bio: "Bio text",
      username_style: null,
      username_style_state: "absent" as const,
      member_card_background: null,
      member_card_background_state: "absent" as const,
    };
    bridgeMocks.getMyProfile.mockResolvedValue(defaultProfile);
    bridgeMocks.getUserProfile.mockResolvedValue(defaultProfile);
    bridgeMocks.removeAvatar.mockResolvedValue(undefined);
    bridgeMocks.removeProfileBanner.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("disables status, bio, banner, and member card background controls when profile fields are unsupported", async () => {
    bridgeMocks.getProfileFieldSupport.mockResolvedValue({
      profile_kv_supported: false,
      profile_status: "unsupported",
      profile_bio: "unsupported",
      username_style: "unsupported",
      profile_banner: "unsupported",
      member_card_background: "unsupported",
    });

    await act(async () => {
      root.render(createElement(AccountProfileSettingsSection));
    });

    await vi.waitFor(() => {
      const statusInput = container.querySelector("#profile-status-client-1") as HTMLInputElement | null;
      expect(statusInput).not.toBeNull();
      expect(statusInput?.disabled).toBe(true);
    });

    const bioInput = container.querySelector("#profile-bio-client-1") as HTMLTextAreaElement | null;
    expect(bioInput?.disabled).toBe(true);
    expect(container.textContent).toContain("Status and bio are unavailable");

    const buttons = [...container.querySelectorAll("button")];
    const changeBannerBtn = buttons.find((b) => b.textContent?.includes("Change banner"));
    const chooseCardBgBtn = buttons.find((b) => b.textContent?.includes("Choose image or GIF"));
    expect(changeBannerBtn?.disabled).toBe(true);
    expect(chooseCardBgBtn?.disabled).toBe(true);
  });

  it("keeps status, bio, banner, and member card background controls enabled when editable", async () => {
    bridgeMocks.getProfileFieldSupport.mockResolvedValue({
      profile_kv_supported: true,
      profile_status: "editable",
      profile_bio: "editable",
      username_style: "editable",
      profile_banner: "editable",
      member_card_background: "editable",
    });

    await act(async () => {
      root.render(createElement(AccountProfileSettingsSection));
    });

    await vi.waitFor(() => {
      const statusInput = container.querySelector("#profile-status-client-1") as HTMLInputElement | null;
      expect(statusInput).not.toBeNull();
      expect(statusInput?.disabled).toBe(false);
    });

    const bioInput = container.querySelector("#profile-bio-client-1") as HTMLTextAreaElement | null;
    expect(bioInput?.disabled).toBe(false);

    const buttons = [...container.querySelectorAll("button")];
    const changeBannerBtn = buttons.find((b) => b.textContent?.includes("Change banner"));
    const chooseCardBgBtn = buttons.find((b) => b.textContent?.includes("Choose image or GIF"));
    expect(changeBannerBtn?.disabled).toBe(false);
    expect(chooseCardBgBtn?.disabled).toBe(false);
  });

  it("disables status and bio inputs when capability detection fails", async () => {
    bridgeMocks.getProfileFieldSupport.mockRejectedValue(new Error("probe failed"));

    await act(async () => {
      root.render(createElement(AccountProfileSettingsSection));
    });

    await vi.waitFor(() => {
      const statusInput = container.querySelector("#profile-status-client-1") as HTMLInputElement | null;
      expect(statusInput).not.toBeNull();
      expect(statusInput?.disabled).toBe(true);
    });

    const bioInput = container.querySelector("#profile-bio-client-1") as HTMLTextAreaElement | null;
    expect(bioInput?.disabled).toBe(true);
  });

  it("renders a two-column layout with the user profile card on the left, fields on the right, and a spanning actions row below", async () => {
    bridgeMocks.getProfileFieldSupport.mockResolvedValue({
      profile_kv_supported: true,
      profile_status: "editable",
      profile_bio: "editable",
      username_style: "editable",
      profile_banner: "editable",
      member_card_background: "editable",
    });

    await act(async () => {
      root.render(createElement(AccountProfileSettingsSection));
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="profile-card-preview"]')).not.toBeNull();
    });

    const grid = container.querySelector('[data-testid="edit-profile-grid"]');
    expect(grid?.classList.contains("grid")).toBe(true);
    expect(grid?.classList.contains("@[42rem]/settings-main:grid-cols-[19rem_minmax(0,1fr)]")).toBe(true);

    const card = container.querySelector('[data-testid="profile-card-preview"]');
    expect(card?.textContent).toContain("Alice");
    expect(card?.textContent).toContain("@alice:example.com");
    expect(card?.textContent).toContain("Online");
    expect(card?.textContent).toContain("Bio text");
    expect(card?.querySelector(".h-14")).not.toBeNull();
    expect(card?.querySelector(".aspect-\\[5\\/2\\]")).toBeNull();

    const cardButtons = [...(card?.querySelectorAll("button") ?? [])];
    expect(cardButtons).toHaveLength(2);
    const changeBannerBtn = card?.querySelector('button[aria-label="Change banner"]') as HTMLButtonElement | null;
    const changeAvatarBtn = card?.querySelector('button[aria-label="Change avatar"]') as HTMLButtonElement | null;
    expect(changeBannerBtn?.disabled).toBe(false);
    expect(changeBannerBtn?.className).toContain("inset-0");
    expect(changeBannerBtn?.querySelector('[aria-hidden="true"]')?.className).toContain("group-hover:opacity-100");
    expect(changeAvatarBtn?.disabled).toBe(false);
    expect(changeAvatarBtn?.querySelector('[data-slot="avatar"]')?.className).toContain("bg-popover");
    const avatarOverlayContent = changeAvatarBtn?.querySelector('[aria-hidden="true"] span');
    expect(avatarOverlayContent?.className).toContain("items-center");
    expect(avatarOverlayContent?.className).toContain("justify-center");
    expect(avatarOverlayContent?.className).toContain("group-hover:opacity-100");

    const actionsRow = container.querySelector('[data-testid="edit-profile-actions"]');
    expect(actionsRow?.classList.contains("@[42rem]/settings-main:col-span-2")).toBe(true);
    const actionButtons = [...(actionsRow?.querySelectorAll("button") ?? [])];
    const saveBtn = actionButtons.find((b) => b.textContent?.includes("Save changes"));
    const removeAvatarBtn = actionButtons.find((b) => b.textContent?.includes("Remove avatar"));
    const removeBannerBtn = actionButtons.find((b) => b.textContent?.includes("Remove banner"));
    expect(saveBtn?.disabled).toBe(true);
    expect(removeAvatarBtn?.disabled).toBe(true);
    expect(removeBannerBtn?.disabled).toBe(true);

    const displayNameInput = container.querySelector("#display-name-client-1") as HTMLInputElement;
    const statusInput = container.querySelector("#profile-status-client-1") as HTMLInputElement;
    const bioInput = container.querySelector("#profile-bio-client-1") as HTMLTextAreaElement;

    await act(async () => {
      setControlValue(displayNameInput, "Alice Updated");
      setControlValue(statusInput, "Building things");
      setControlValue(bioInput, "Line one\nLine two");
    });

    expect(card?.textContent).toContain("Alice Updated");
    expect(card?.textContent).toContain("Building things");
    expect(card?.textContent).toContain("Line one\nLine two");
    expect(saveBtn?.disabled).toBe(false);
  });

  it("enables remove avatar and remove banner in the spanning row when saved media exists", async () => {
    const profileWithMedia = {
      user_id: "@alice:example.com",
      device_id: "DEVICE1",
      display_name: "Alice",
      avatar_url: "mxc://example.com/avatar-1",
      banner_url: "mxc://example.com/banner-1",
      profile_status: null,
      profile_bio: null,
      username_style: null,
      username_style_state: "absent" as const,
      member_card_background: null,
      member_card_background_state: "absent" as const,
    };
    bridgeMocks.getMyProfile.mockResolvedValue(profileWithMedia);
    bridgeMocks.getUserProfile.mockResolvedValue(profileWithMedia);
    bridgeMocks.getProfileFieldSupport.mockResolvedValue({
      profile_kv_supported: true,
      profile_status: "editable",
      profile_bio: "editable",
      username_style: "editable",
      profile_banner: "editable",
      member_card_background: "editable",
    });

    await act(async () => {
      root.render(createElement(AccountProfileSettingsSection));
    });

    await vi.waitFor(() => {
      const card = container.querySelector('[data-testid="profile-card-preview"]');
      expect(card?.querySelector(".aspect-\\[5\\/2\\]")).not.toBeNull();
    });

    const actionsRow = container.querySelector('[data-testid="edit-profile-actions"]');
    const actionButtons = [...(actionsRow?.querySelectorAll("button") ?? [])];
    const removeAvatarBtn = actionButtons.find((b) => b.textContent?.includes("Remove avatar"));
    const removeBannerBtn = actionButtons.find((b) => b.textContent?.includes("Remove banner"));
    expect(removeAvatarBtn?.disabled).toBe(false);
    expect(removeBannerBtn?.disabled).toBe(false);

    await act(async () => {
      removeBannerBtn?.click();
    });
    expect(bridgeMocks.removeProfileBanner).toHaveBeenCalledWith("client-1");

    await act(async () => {
      removeAvatarBtn?.click();
    });
    expect(bridgeMocks.removeAvatar).toHaveBeenCalledWith("client-1");
  });

  it("renders the member list card background section directly below edit profile", async () => {
    bridgeMocks.getProfileFieldSupport.mockResolvedValue({
      profile_kv_supported: true,
      profile_status: "editable",
      profile_bio: "editable",
      username_style: "editable",
      profile_banner: "editable",
      member_card_background: "editable",
    });

    await act(async () => {
      root.render(createElement(AccountProfileSettingsSection));
    });

    await vi.waitFor(() => {
      expect(container.querySelector('[data-testid="profile-card-preview"]')).not.toBeNull();
    });

    const settingIds = [...container.querySelectorAll("[data-setting-id]")].map((element) =>
      element.getAttribute("data-setting-id"),
    );
    expect(settingIds).toEqual([
      "setting-account.edit-profile",
      "setting-account.member-card-background",
      "setting-account.name-style",
    ]);

    const subheadings = [...container.querySelectorAll("[data-settings-subheading]")].map((element) =>
      element.textContent?.trim(),
    );
    expect(subheadings).toEqual([
      "Edit profile",
      "Member list card background",
      "Name style",
    ]);
  });
});
