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
    onConfirm: (edit: { crop: { positionX: number; positionY: number; zoom: number }; file: File; name: string }) => void;
    onCancel: () => void;
  }) => (file ? (
    <div>
      <button
        type="button"
        onClick={() => onConfirm({
          crop: { positionX: 0.5, positionY: 0.5, zoom: 1 },
          file,
          name: file.name,
        })}
      >
        {confirmLabel ?? "Apply crop"}
      </button>
      <button type="button" onClick={onCancel}>Cancel crop</button>
    </div>
  ) : null),
  AvatarEditPreview: () => <div data-testid="avatar-edit-preview" />,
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

describe("SpaceGeneralSettings banner upload pipeline", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
    bridgeMocks.savePendingAvatar.mockResolvedValue(undefined);
    bridgeMocks.setSpaceBanner.mockResolvedValue(undefined);
    bridgeMocks.fetchSpaces.mockResolvedValue(undefined);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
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

    const removeButtons = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).filter(
      button => button.textContent?.trim() === "Remove",
    );
    const removeBannerButton = removeButtons[1];
    expect(removeBannerButton).toBeTruthy();

    await act(async () => {
      removeBannerButton!.click();
    });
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
      getButton("Apply crop")!.click();
    });
    await act(async () => {
      Object.defineProperty(bannerInput, "files", { value: [bannerFile], configurable: true });
      bannerInput.dispatchEvent(new Event("change", { bubbles: true }));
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

  async function renderSettings(space: SpaceSummary, onReloadSettings: () => Promise<void>) {
    await act(async () => {
      root.render(
        <SpaceGeneralSettings
          space={space}
          settings={makeSettings()}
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

function makeSettings(): SpaceSettingsState {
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
  };
}
