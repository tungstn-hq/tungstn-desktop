// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreCommandError } from "@/core/bridge/common";
import type { SpaceSettingsState, SpaceSummary } from "@/core/types";
import { SPACE_BANNER_DEFAULT_CROP } from "@/shared/space-banner";
import { defaultSpacePermissions } from "../../model/space-settings";
import { SpaceGeneralSettings } from "./space-general-settings";

const bridgeMocks = vi.hoisted(() => ({
  savePendingAvatar: vi.fn(),
  setSpaceAvatar: vi.fn(),
  setSpaceBanner: vi.fn(),
  setRoomName: vi.fn(),
  setRoomTopic: vi.fn(),
  leaveRoom: vi.fn(),
  fetchRooms: vi.fn(),
  setActiveRoom: vi.fn(),
  fetchSpaces: vi.fn(),
  setActiveSpace: vi.fn(),
  discardUploadGrant: vi.fn(),
}));

vi.mock("@/core/platform/upload-files", () => ({
  discardUploadGrant: (...args: unknown[]) => bridgeMocks.discardUploadGrant(...args),
  openUploadPicker: () => undefined,
}));

vi.mock("@/shared/avatar-image-service", () => ({
  savePendingAvatar: (...args: unknown[]) => bridgeMocks.savePendingAvatar(...args),
}));

vi.mock("@/shared/avatar-crop-dialog", () => ({
  AvatarCropDialog: ({
    file,
    confirmLabel,
    onConfirm,
    onCancel,
  }: {
    file: File | null;
    confirmLabel?: string;
    onConfirm: (edit: {
      crop: { positionX: number; positionY: number; zoom: number };
      file: File;
      name: string;
    }) => void;
    onCancel: () => void;
  }) => (file ? (
    <div data-testid="avatar-crop-dialog">
      <button
        type="button"
        data-testid="confirm-avatar-crop"
        onClick={() => onConfirm({
          crop: { positionX: 0.5, positionY: 0.5, zoom: 1 },
          file,
          name: file.name,
        })}
      >
        {confirmLabel ?? "Apply crop"}
      </button>
      <button type="button" data-testid="cancel-avatar-crop" onClick={onCancel}>
        Cancel avatar crop
      </button>
    </div>
  ) : null),
  AvatarEditPreview: () => <div data-testid="avatar-edit-preview" />,
}));

vi.mock("@/shared/image-crop-dialog", () => ({
  ImageCropDialog: ({
    file,
    defaultCrop,
    confirmLabel,
    onConfirm,
    onCancel,
  }: {
    file: File | null;
    defaultCrop?: { positionX: number; positionY: number; zoom: number };
    confirmLabel?: string;
    onConfirm: (edit: {
      crop: { positionX: number; positionY: number; zoom: number };
      file: File;
      name: string;
    }) => void;
    onCancel: () => void;
  }) => (file ? (
    <div data-testid="banner-crop-dialog">
      <button
        type="button"
        data-testid="confirm-banner-crop"
        onClick={() => onConfirm({
          crop: defaultCrop ?? { positionX: 0.5, positionY: 0.5, zoom: 1 },
          file,
          name: file.name,
        })}
      >
        {confirmLabel ?? "Apply crop"}
      </button>
      <button type="button" data-testid="cancel-banner-crop" onClick={onCancel}>
        Cancel banner crop
      </button>
    </div>
  ) : null),
  ImageEditPreview: () => <div data-testid="banner-edit-preview" />,
}));

vi.mock("@/core/bridge/spaces", () => ({
  setSpaceAvatar: (...args: unknown[]) => bridgeMocks.setSpaceAvatar(...args),
  setSpaceBanner: (...args: unknown[]) => bridgeMocks.setSpaceBanner(...args),
}));

vi.mock("@/core/bridge/rooms", () => ({
  setRoomName: (...args: unknown[]) => bridgeMocks.setRoomName(...args),
  setRoomTopic: (...args: unknown[]) => bridgeMocks.setRoomTopic(...args),
  leaveRoom: (...args: unknown[]) => bridgeMocks.leaveRoom(...args),
}));

vi.mock("@/stores/room-store", () => ({
  useRoomStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      fetchRooms: bridgeMocks.fetchRooms,
      setActiveRoom: bridgeMocks.setActiveRoom,
    }),
}));

vi.mock("@/stores/space-store", () => ({
  useSpaceStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      fetchSpaces: bridgeMocks.fetchSpaces,
      setActiveSpace: bridgeMocks.setActiveSpace,
    }),
}));

function setControlValue(control: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = control instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(control, value);
  control.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("SpaceGeneralSettings", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
    bridgeMocks.savePendingAvatar.mockResolvedValue(undefined);
    bridgeMocks.setSpaceAvatar.mockResolvedValue(undefined);
    bridgeMocks.setSpaceBanner.mockResolvedValue(undefined);
    bridgeMocks.setRoomName.mockResolvedValue(undefined);
    bridgeMocks.setRoomTopic.mockResolvedValue(undefined);
    bridgeMocks.fetchSpaces.mockResolvedValue(undefined);
    bridgeMocks.fetchRooms.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders the two-column profile preview layout, updates live, and wraps Leave Space in SettingsPanel", async () => {
    await renderSettings(
      makeSpace({
        display_name: "Engineering",
        topic: "All engineering teams",
        avatar_url: "mxc://example.org/space-avatar",
        permalink: "https://matrix.to/#/%23eng:example.org",
      }),
      vi.fn().mockResolvedValue(undefined),
      makeSettings({ canonical_alias: "#eng:example.org" }),
    );

    const grid = container.querySelector('[data-testid="space-profile-grid"]');
    expect(grid?.hasAttribute("data-room-profile-editor")).toBe(true);
    expect(grid?.className).toContain("grid");
    expect(grid?.className).toContain("@[42rem]/settings-main:grid-cols-[19rem_minmax(0,1fr)]");

    const preview = container.querySelector('[data-testid="space-card-preview"]');
    expect(preview?.textContent).toContain("Engineering");
    expect(preview?.textContent).toContain("#eng:example.org");
    expect(preview?.textContent).not.toContain("!space:example.org");
    expect(preview?.textContent).toContain("All engineering teams");

    const avatarTrigger = preview?.querySelector<HTMLButtonElement>(
      'button[aria-label="Change avatar"]',
    );
    expect(avatarTrigger).not.toBeNull();
    expect(avatarTrigger?.disabled).toBe(false);
    expect(avatarTrigger?.className).toContain("bg-popover");
    expect(avatarTrigger?.parentElement?.className).toContain("bg-popover");
    expect(avatarTrigger?.parentElement?.className).toContain("rounded-[36%]");
    const avatarEl = avatarTrigger?.querySelector('[data-slot="avatar"]');
    expect(avatarEl?.className).toContain("bg-popover");
    expect(avatarEl?.className).toContain("after:hidden");
    expect(avatarEl?.className).toContain("rounded-[36%]");

    const bannerTrigger = preview?.querySelector<HTMLButtonElement>(
      'button[aria-label="Change banner"]',
    );
    expect(bannerTrigger).not.toBeNull();
    expect(bannerTrigger?.disabled).toBe(false);

    const actions = container.querySelector('[data-testid="space-profile-actions"]');
    expect(actions?.className).toContain("@[42rem]/settings-main:col-span-2");
    expect(actions?.textContent).toContain("Save changes");
    expect(actions?.textContent).toContain("Remove avatar");
    expect(actions?.textContent).toContain("Remove banner");
    expect(actions?.textContent).toContain("Cancel");

    const nameInput = container.querySelector<HTMLInputElement>('input:not([type="file"])');
    const topicInput = container.querySelector<HTMLTextAreaElement>("textarea");
    expect(nameInput).not.toBeNull();
    expect(topicInput).not.toBeNull();
    expect(nameInput?.parentElement?.className).toContain("flex-col");
    expect(nameInput?.parentElement?.className).toContain("gap-2");
    expect(topicInput?.parentElement?.className).toContain("flex-col");
    expect(topicInput?.parentElement?.className).toContain("gap-2");
    const nameLabel = container.querySelector<HTMLLabelElement>(`label[for="${nameInput!.id}"]`);
    const topicLabel = container.querySelector<HTMLLabelElement>(`label[for="${topicInput!.id}"]`);
    expect(nameLabel?.className).toContain("block");
    expect(topicLabel?.className).toContain("block");
    expect(nameLabel?.className).not.toContain("leading-none");
    expect(topicLabel?.className).not.toContain("leading-none");

    await act(async () => {
      setControlValue(nameInput!, "Platform Org");
      setControlValue(topicInput!, "Core infrastructure and release engineering");
    });

    expect(preview?.textContent).toContain("Platform Org");
    expect(preview?.textContent).toContain("Core infrastructure and release engineering");

    const bannerInput = Array.from(container.querySelectorAll<HTMLInputElement>("input[type='file']"))[1]!;
    const bannerFile = new File([new Uint8Array([1, 2, 3])], "hero.png", { type: "image/png" });
    await act(async () => {
      Object.defineProperty(bannerInput, "files", { value: [bannerFile], configurable: true });
      bannerInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="confirm-banner-crop"]')!.click();
    });
    expect(preview?.querySelector('[data-testid="banner-edit-preview"]')).not.toBeNull();

    const cancelBtn = getButton("Cancel");
    expect(cancelBtn?.disabled).toBe(false);
    await act(async () => {
      cancelBtn?.click();
    });

    expect(preview?.textContent).toContain("Engineering");
    expect(preview?.textContent).toContain("All engineering teams");
    expect(preview?.querySelector('[data-testid="banner-edit-preview"]')).toBeNull();
    expect(bridgeMocks.discardUploadGrant).toHaveBeenCalledWith(bannerFile);
    expect(cancelBtn?.disabled).toBe(true);

    // Leave Space is rendered inside a SettingsPanel (with data-settings-subheading).
    const headings = Array.from(container.querySelectorAll<HTMLElement>("[data-settings-subheading]")).map(
      (el) => el.textContent?.trim(),
    );
    expect(headings).toContain("Space profile");
    expect(headings).toContain("Leave Space");
  });

  it("disables editing controls when permissions are read-only without dimming avatar or banner preview", async () => {
    await renderSettings(
      makeSpace({
        avatar_url: "mxc://example.org/space-avatar",
        banner_url: "mxc://example.org/space-banner",
      }),
      vi.fn().mockResolvedValue(undefined),
      makeSettings({
        permissions: {
          ...defaultSpacePermissions,
          can_edit_avatar: false,
          can_edit_name: false,
          can_edit_topic: false,
        },
      }),
    );

    const avatarTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Change avatar"]',
    );
    expect(avatarTrigger?.disabled).toBe(true);
    expect(avatarTrigger?.className).toContain("disabled:opacity-100");

    const bannerTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Change banner"]',
    );
    expect(bannerTrigger?.disabled).toBe(true);
    expect(bannerTrigger?.className).toContain("disabled:opacity-100");

    const nameInput = container.querySelector<HTMLInputElement>('input:not([type="file"])');
    const topicInput = container.querySelector<HTMLTextAreaElement>("textarea");
    expect(nameInput?.disabled).toBe(true);
    expect(topicInput?.disabled).toBe(true);
  });

  it("omits the address subtitle when settings has canonical_alias: null even if space.permalink has an old alias, and falls back only while settings is null", async () => {
    await renderSettings(
      makeSpace({
        display_name: "Private Space",
        permalink: "https://matrix.to/#/%23old:example.org",
      }),
      vi.fn().mockResolvedValue(undefined),
      makeSettings({ canonical_alias: null }),
    );

    const preview = container.querySelector('[data-testid="space-card-preview"]');
    expect(preview?.textContent).toContain("Private Space");
    expect(preview?.textContent).not.toContain("#old:example.org");
    expect(preview?.textContent).not.toContain("!space:example.org");
    expect(preview?.textContent).not.toContain("matrix.to");

    // While settings is still loading (null), fall back to roomCanonicalAlias(space).
    await renderSettings(
      makeSpace({
        display_name: "Private Space",
        permalink: "https://matrix.to/#/%23old:example.org",
      }),
      vi.fn().mockResolvedValue(undefined),
      null,
    );

    expect(preview?.textContent).toContain("#old:example.org");

    // Non-alias permalinks still omit the subtitle while settings is null.
    await renderSettings(
      makeSpace({
        display_name: "Private Space",
        permalink: "https://matrix.to/#/!space:example.org?via=example.org",
      }),
      vi.fn().mockResolvedValue(undefined),
      null,
    );

    expect(preview?.textContent).not.toContain("!space:example.org");
    expect(preview?.textContent).not.toContain("matrix.to");
  });

  it("focuses the Name input instead of Change banner when clicking Cancel after editing name", async () => {
    await renderSettings(makeSpace(), vi.fn().mockResolvedValue(undefined));

    const nameInput = container.querySelector<HTMLInputElement>('input:not([type="file"])')!;
    const bannerButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Change banner"]',
    )!;

    await act(async () => {
      setControlValue(nameInput, "Renamed Space");
    });

    const cancelButton = getButton("Cancel")!;
    expect(cancelButton.disabled).toBe(false);

    await act(async () => {
      cancelButton.click();
    });

    expect(document.activeElement).toBe(nameInput);
    expect(document.activeElement).not.toBe(bannerButton);
  });

  it("clears staged-only avatar and banner without marking server removal and discards upload grants", async () => {
    await renderSettings(
      makeSpace({ avatar_url: null, banner_url: null }),
      vi.fn().mockResolvedValue(undefined),
    );

    const fileInputs = Array.from(container.querySelectorAll<HTMLInputElement>("input[type='file']"));
    const avatarInput = fileInputs[0]!;
    const bannerInput = fileInputs[1]!;

    const avatarFile = new File([new Uint8Array([1, 2])], "avatar.png", { type: "image/png" });
    const bannerFile = new File([new Uint8Array([3, 4])], "banner.png", { type: "image/png" });

    await act(async () => {
      Object.defineProperty(avatarInput, "files", { value: [avatarFile], configurable: true });
      avatarInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="confirm-avatar-crop"]')!.click();
    });

    await act(async () => {
      Object.defineProperty(bannerInput, "files", { value: [bannerFile], configurable: true });
      bannerInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="confirm-banner-crop"]')!.click();
    });

    expect(getButton("Save changes")?.disabled).toBe(false);
    expect(getButton("Remove avatar")?.disabled).toBe(false);
    expect(getButton("Remove banner")?.disabled).toBe(false);

    await act(async () => {
      getButton("Remove avatar")!.click();
    });
    expect(bridgeMocks.discardUploadGrant).toHaveBeenCalledWith(avatarFile);
    expect(container.textContent).not.toContain("Avatar will be removed.");
    expect(getButton("Remove avatar")?.disabled).toBe(true);

    await act(async () => {
      getButton("Remove banner")!.click();
    });
    expect(bridgeMocks.discardUploadGrant).toHaveBeenCalledWith(bannerFile);
    expect(container.textContent).not.toContain("Banner will be removed.");
    expect(getButton("Remove banner")?.disabled).toBe(true);
    expect(getButton("Save changes")?.disabled).toBe(true);
    expect(getButton("Cancel")?.disabled).toBe(true);
  });

  it("discards upload grants on crop cancel and unmount", async () => {
    await renderSettings(makeSpace(), vi.fn().mockResolvedValue(undefined));

    const fileInputs = Array.from(container.querySelectorAll<HTMLInputElement>("input[type='file']"));
    const avatarInput = fileInputs[0]!;
    const bannerInput = fileInputs[1]!;

    const canceledBanner = new File([new Uint8Array([1])], "canceled.png", { type: "image/png" });
    await act(async () => {
      Object.defineProperty(bannerInput, "files", { value: [canceledBanner], configurable: true });
      bannerInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="cancel-banner-crop"]')!.click();
    });
    expect(bridgeMocks.discardUploadGrant).toHaveBeenCalledWith(canceledBanner);

    const pendingAvatar = new File([new Uint8Array([2])], "pending-avatar.png", { type: "image/png" });
    const pendingBanner = new File([new Uint8Array([3])], "pending-banner.png", { type: "image/png" });
    await act(async () => {
      Object.defineProperty(avatarInput, "files", { value: [pendingAvatar], configurable: true });
      avatarInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="confirm-avatar-crop"]')!.click();
    });
    await act(async () => {
      Object.defineProperty(bannerInput, "files", { value: [pendingBanner], configurable: true });
      bannerInput.dispatchEvent(new Event("change", { bubbles: true }));
    });

    bridgeMocks.discardUploadGrant.mockClear();
    await act(async () => {
      root.unmount();
    });
    expect(bridgeMocks.discardUploadGrant).toHaveBeenCalledTimes(2);
    expect(bridgeMocks.discardUploadGrant).toHaveBeenCalledWith(pendingAvatar);
    expect(bridgeMocks.discardUploadGrant).toHaveBeenCalledWith(pendingBanner);
  });

  it("saves cropped space banners through savePendingAvatar instead of inline JSON bytes", async () => {
    const onReloadSettings = vi.fn().mockResolvedValue(undefined);
    await renderSettings(makeSpace(), onReloadSettings);

    const fileInputs = Array.from(container.querySelectorAll<HTMLInputElement>("input[type='file']"));
    const bannerInput = fileInputs[1];
    expect(bannerInput).toBeTruthy();

    const bannerFile = new File([new Uint8Array([1, 2, 3, 4])], "space-banner.webp", {
      type: "image/webp",
    });
    await act(async () => {
      Object.defineProperty(bannerInput!, "files", { value: [bannerFile], configurable: true });
      bannerInput!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="confirm-banner-crop"]')!.click();
    });

    const saveButton = getButton("Save changes");
    expect(saveButton?.disabled).toBe(false);
    await act(async () => {
      saveButton!.click();
    });

    expect(bridgeMocks.savePendingAvatar).toHaveBeenCalledWith(
      { kind: "space-banner", clientId: "client-1", spaceId: "!space:example.org" },
      { crop: SPACE_BANNER_DEFAULT_CROP, file: bannerFile, name: "space-banner.webp" },
      undefined,
    );
    expect(bridgeMocks.setSpaceBanner).not.toHaveBeenCalled();
    expect(onReloadSettings).toHaveBeenCalledTimes(1);
  });

  it("offers Send anyway when banner metadata stripping fails and retries with skipMetadataStripping", async () => {
    const onReloadSettings = vi.fn().mockResolvedValue(undefined);
    bridgeMocks.savePendingAvatar
      .mockRejectedValueOnce(new CoreCommandError({
        kind: "Other",
        code: "ImagePreparationFailed",
        matrixErrorCode: null,
        httpStatusCode: null,
        message: "Metadata removal failed",
      }))
      .mockResolvedValueOnce(undefined);

    await renderSettings(makeSpace(), onReloadSettings);

    const bannerInput = Array.from(container.querySelectorAll<HTMLInputElement>("input[type='file']"))[1]!;
    const bannerFile = new File([new Uint8Array([9, 8, 7])], "animated.gif", {
      type: "image/gif",
    });
    await act(async () => {
      Object.defineProperty(bannerInput, "files", { value: [bannerFile], configurable: true });
      bannerInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="confirm-banner-crop"]')!.click();
    });

    await act(async () => {
      getButton("Save changes")!.click();
    });

    const sendAnyway = getButton("Send anyway");
    expect(sendAnyway).not.toBeNull();
    await act(async () => {
      sendAnyway!.click();
    });

    expect(bridgeMocks.savePendingAvatar).toHaveBeenLastCalledWith(
      { kind: "space-banner", clientId: "client-1", spaceId: "!space:example.org" },
      { crop: SPACE_BANNER_DEFAULT_CROP, file: bannerFile, name: "animated.gif" },
      { skipMetadataStripping: true },
    );
    expect(onReloadSettings).toHaveBeenCalledTimes(1);
  });

  it("clears an existing banner via setSpaceBanner(null, null)", async () => {
    const onReloadSettings = vi.fn().mockResolvedValue(undefined);
    await renderSettings(
      makeSpace({ banner_url: "mxc://example.org/existing-banner" }),
      onReloadSettings,
    );

    const removeBannerButton = getButton("Remove banner");
    expect(removeBannerButton).toBeTruthy();
    expect(removeBannerButton?.disabled).toBe(false);

    await act(async () => {
      removeBannerButton!.click();
    });
    expect(container.textContent).toContain("Banner will be removed.");
    expect(removeBannerButton?.disabled).toBe(true);

    await act(async () => {
      getButton("Save changes")!.click();
    });

    expect(bridgeMocks.setSpaceBanner).toHaveBeenCalledWith(
      "client-1",
      "!space:example.org",
      null,
      null,
    );
    expect(bridgeMocks.savePendingAvatar).not.toHaveBeenCalled();
  });

  it("scopes Send anyway metadata bypass strictly to the failing target when both avatar and banner are pending", async () => {
    const onReloadSettings = vi.fn().mockResolvedValue(undefined);
    const metadataError = new CoreCommandError({
      kind: "Other",
      code: "ImagePreparationFailed",
      matrixErrorCode: null,
      httpStatusCode: null,
      message: "Metadata removal failed",
    });
    bridgeMocks.savePendingAvatar
      .mockRejectedValueOnce(metadataError) // space avatar normal attempt fails
      .mockResolvedValueOnce(undefined) // space avatar bypass succeeds
      .mockRejectedValueOnce(metadataError) // space banner normal attempt fails independently
      .mockResolvedValueOnce(undefined); // space banner bypass succeeds

    await renderSettings(makeSpace(), onReloadSettings);

    const fileInputs = Array.from(container.querySelectorAll<HTMLInputElement>("input[type='file']"));
    const avatarInput = fileInputs[0]!;
    const bannerInput = fileInputs[1]!;

    const avatarFile = new File([new Uint8Array([1, 2, 3])], "space-avatar.jpg", {
      type: "image/jpeg",
    });
    const bannerFile = new File([new Uint8Array([4, 5, 6])], "space-banner.jpg", {
      type: "image/jpeg",
    });

    await act(async () => {
      Object.defineProperty(avatarInput, "files", { value: [avatarFile], configurable: true });
      avatarInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="confirm-avatar-crop"]')!.click();
    });
    await act(async () => {
      Object.defineProperty(bannerInput, "files", { value: [bannerFile], configurable: true });
      bannerInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="confirm-banner-crop"]')!.click();
    });

    // Initial save fails on avatar; banner is not attempted yet.
    await act(async () => {
      getButton("Save changes")!.click();
    });
    expect(bridgeMocks.savePendingAvatar).toHaveBeenCalledTimes(1);
    expect(bridgeMocks.savePendingAvatar).toHaveBeenNthCalledWith(
      1,
      { kind: "space", clientId: "client-1", spaceId: "!space:example.org" },
      { crop: { positionX: 0.5, positionY: 0.5, zoom: 1 }, file: avatarFile, name: "space-avatar.jpg" },
      undefined,
    );

    // Clicking Send anyway bypasses metadata stripping ONLY for avatar, NOT banner.
    const avatarSendAnyway = getButton("Send anyway");
    expect(avatarSendAnyway).not.toBeNull();
    await act(async () => {
      avatarSendAnyway!.click();
    });

    expect(bridgeMocks.savePendingAvatar).toHaveBeenCalledTimes(3);
    expect(bridgeMocks.savePendingAvatar).toHaveBeenNthCalledWith(
      2,
      { kind: "space", clientId: "client-1", spaceId: "!space:example.org" },
      { crop: { positionX: 0.5, positionY: 0.5, zoom: 1 }, file: avatarFile, name: "space-avatar.jpg" },
      { skipMetadataStripping: true },
    );
    expect(bridgeMocks.savePendingAvatar).toHaveBeenNthCalledWith(
      3,
      { kind: "space-banner", clientId: "client-1", spaceId: "!space:example.org" },
      { crop: SPACE_BANNER_DEFAULT_CROP, file: bannerFile, name: "space-banner.jpg" },
      undefined,
    );

    // Banner failure offers its own separate Send anyway confirmation.
    const bannerSendAnyway = getButton("Send anyway");
    expect(bannerSendAnyway).not.toBeNull();
    await act(async () => {
      bannerSendAnyway!.click();
    });

    expect(bridgeMocks.savePendingAvatar).toHaveBeenCalledTimes(4);
    expect(bridgeMocks.savePendingAvatar).toHaveBeenNthCalledWith(
      4,
      { kind: "space-banner", clientId: "client-1", spaceId: "!space:example.org" },
      { crop: SPACE_BANNER_DEFAULT_CROP, file: bannerFile, name: "space-banner.jpg" },
      { skipMetadataStripping: true },
    );
    expect(onReloadSettings).toHaveBeenCalledTimes(1);
  });

  async function renderSettings(
    space: SpaceSummary,
    onReloadSettings: () => Promise<void>,
    settings?: SpaceSettingsState | null,
  ) {
    const resolvedSettings = settings === undefined ? makeSettings() : settings;
    await act(async () => {
      root.render(
        <SpaceGeneralSettings
          space={space}
          settings={resolvedSettings}
          heroColor="#3b82f6"
          onClose={vi.fn()}
          onReloadSettings={onReloadSettings}
        />,
      );
    });
  }

  function getButton(label: string): HTMLButtonElement | null {
    return (
      Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
        button => button.textContent?.trim() === label,
      ) ?? null
    );
  }
});

function makeSpace(overrides: Partial<SpaceSummary> = {}): SpaceSummary {
  return {
    client_id: "client-1",
    space_id: "!space:example.org",
    display_name: "Space name",
    order: null,
    avatar_url: null,
    banner_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_reason: null,
      successor_room_id: null,
    },
    membership: "Joined",
    ...overrides,
  };
}

function makeSettings(overrides: Partial<SpaceSettingsState> = {}): SpaceSettingsState {
  return {
    permissions: {
      ...defaultSpacePermissions,
      can_edit_avatar: true,
      can_edit_name: true,
      can_edit_topic: true,
    },
    join_rule: "Invite",
    join_rule_raw: "invite",
    guest_access: "Forbidden",
    guest_access_raw: "forbidden",
    history_visibility: "Shared",
    history_visibility_raw: "shared",
    canonical_alias: null,
    alt_aliases: [],
    permalink: null,
    directory_visibility: "Private",
    directory_visibility_raw: "private",
    directory_visibility_supported: true,
    can_change_directory_visibility: true,
    room_version: "10",
    room_type: "m.space",
    upgrade: {
      predecessor_room_id: null,
      successor_reason: null,
      successor_room_id: null,
    },
    member_count: 1,
    ...overrides,
  };
}
