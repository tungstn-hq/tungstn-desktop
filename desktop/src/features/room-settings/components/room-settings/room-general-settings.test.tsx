// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoomType, type Permissions, type RoomSummary } from "@/core/types";
import { RoomGeneralSettings } from "./room-general-settings";

const bridgeMocks = vi.hoisted(() => ({
  savePendingAvatar: vi.fn(),
  setRoomAvatar: vi.fn(),
  setRoomName: vi.fn(),
  setRoomTopic: vi.fn(),
  leaveRoom: vi.fn(),
  fetchRooms: vi.fn(),
  setActiveRoom: vi.fn(),
  fetchSpaces: vi.fn(),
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

vi.mock("@/core/bridge/rooms", () => ({
  setRoomAvatar: (...args: unknown[]) => bridgeMocks.setRoomAvatar(...args),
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
    }),
}));

function makeRoom(overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    client_id: "client-1",
    room_id: "!room:example.org",
    display_name: "General Chat",
    avatar_url: "mxc://example.org/room-avatar",
    topic: "Welcome to the room",
    permalink: "https://matrix.to/#/%23general:example.org",
    room_version: "11",
    upgrade: {
      predecessor_room_id: null,
      successor_reason: null,
      successor_room_id: null,
    },
    room_type: RoomType.Default,
    membership: "Joined",
    is_encrypted: true,
    is_direct: false,
    invite_sender_id: null,
    can_invite: true,
    unread_count: 0,
    highlight_count: 0,
    last_event_timestamp: null,
    last_event_preview: null,
    push_rule: "Notify",
    member_count: 4,
    ...overrides,
  };
}

function makePermissions(overrides: Partial<Permissions> = {}): Permissions {
  return {
    can_ban: true,
    can_change_roles: true,
    can_change_visibility: true,
    can_edit_avatar: true,
    can_edit_children: true,
    can_edit_emoticons: true,
    can_edit_name: true,
    can_edit_topic: true,
    can_enable_e2ee: true,
    can_invite: true,
    can_kick: true,
    can_redact_others: true,
    can_send_message: true,
    can_upgrade_room: true,
    ...overrides,
  };
}

function setControlValue(control: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = control instanceof HTMLTextAreaElement
    ? HTMLTextAreaElement.prototype
    : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(control, value);
  control.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("RoomGeneralSettings", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    vi.clearAllMocks();
    bridgeMocks.fetchRooms.mockResolvedValue(undefined);
    bridgeMocks.fetchSpaces.mockResolvedValue(undefined);
    bridgeMocks.setRoomAvatar.mockResolvedValue(undefined);
    bridgeMocks.setRoomName.mockResolvedValue(undefined);
    bridgeMocks.setRoomTopic.mockResolvedValue(undefined);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("renders the two-column profile preview layout and updates live as name and topic change", async () => {
    await act(async () => {
      root.render(
        <RoomGeneralSettings
          room={makeRoom()}
          permissions={makePermissions()}
          onClose={vi.fn()}
          onReloadPermissions={vi.fn().mockResolvedValue(undefined)}
        />,
      );
    });

    const grid = container.querySelector('[data-testid="room-profile-grid"]');
    expect(grid?.className).toContain("grid");
    expect(grid?.className).toContain("@[42rem]/settings-main:grid-cols-[19rem_minmax(0,1fr)]");

    const preview = container.querySelector('[data-testid="room-card-preview"]');
    expect(preview?.textContent).toContain("General Chat");
    expect(preview?.textContent).toContain("#general:example.org");
    expect(preview?.textContent).not.toContain("!room:example.org");
    expect(preview?.textContent).toContain("Welcome to the room");

    const avatarTrigger = preview?.querySelector<HTMLButtonElement>(
      'button[aria-label="Change avatar"]',
    );
    expect(avatarTrigger).not.toBeNull();
    expect(avatarTrigger?.disabled).toBe(false);
    expect(avatarTrigger?.className).toContain("bg-popover");
    expect(avatarTrigger?.parentElement?.className).toContain("bg-popover");
    const avatarEl = avatarTrigger?.querySelector('[data-slot="avatar"]');
    expect(avatarEl?.className).toContain("bg-popover");
    expect(avatarEl?.className).toContain("after:hidden");

    const actions = container.querySelector('[data-testid="room-profile-actions"]');
    expect(actions?.className).toContain("@[42rem]/settings-main:col-span-2");
    expect(actions?.textContent).toContain("Save changes");
    expect(actions?.textContent).toContain("Remove avatar");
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
      setControlValue(nameInput!, "Release Room");
      setControlValue(topicInput!, "Coordination for the next release");
    });

    expect(preview?.textContent).toContain("Release Room");
    expect(preview?.textContent).toContain("Coordination for the next release");

    const cancelBtn = Array.from(actions?.querySelectorAll("button") ?? []).find(
      (btn) => btn.textContent?.trim() === "Cancel",
    );
    expect(cancelBtn?.disabled).toBe(false);

    await act(async () => {
      cancelBtn?.click();
    });

    expect(preview?.textContent).toContain("General Chat");
    expect(preview?.textContent).toContain("Welcome to the room");
    expect(cancelBtn?.disabled).toBe(true);
  });

  it("stages avatar removal, allows saving removal, and resets cleanly when pending avatar has no saved server avatar", async () => {
    const onReloadPermissions = vi.fn().mockResolvedValue(undefined);
    await act(async () => {
      root.render(
        <RoomGeneralSettings
          room={makeRoom()}
          permissions={makePermissions()}
          onClose={vi.fn()}
          onReloadPermissions={onReloadPermissions}
        />,
      );
    });

    const actions = container.querySelector('[data-testid="room-profile-actions"]');
    const saveBtn = Array.from(actions?.querySelectorAll("button") ?? []).find(
      (btn) => btn.textContent?.includes("Save changes"),
    );
    const removeBtn = Array.from(actions?.querySelectorAll("button") ?? []).find(
      (btn) => btn.textContent?.includes("Remove avatar"),
    );
    expect(saveBtn?.disabled).toBe(true);
    expect(removeBtn?.disabled).toBe(false);

    await act(async () => {
      removeBtn?.click();
    });

    expect(removeBtn?.disabled).toBe(true);
    expect(saveBtn?.disabled).toBe(false);
    expect(container.textContent).toContain("Avatar will be removed.");

    await act(async () => {
      saveBtn?.click();
      await Promise.resolve();
    });

    expect(bridgeMocks.setRoomAvatar).toHaveBeenCalledWith(
      "client-1",
      "!room:example.org",
      null,
      null,
    );
    expect(onReloadPermissions).toHaveBeenCalledTimes(1);
  });

  it("disables editing controls when permissions are read-only without dimming the avatar preview", async () => {
    await act(async () => {
      root.render(
        <RoomGeneralSettings
          room={makeRoom()}
          permissions={makePermissions({
            can_edit_avatar: false,
            can_edit_name: false,
            can_edit_topic: false,
          })}
          onClose={vi.fn()}
          onReloadPermissions={vi.fn().mockResolvedValue(undefined)}
        />,
      );
    });

    const avatarTrigger = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Change avatar"]',
    );
    expect(avatarTrigger?.disabled).toBe(true);
    expect(avatarTrigger?.className).toContain("disabled:opacity-100");

    const nameInput = container.querySelector<HTMLInputElement>('input:not([type="file"])');
    const topicInput = container.querySelector<HTMLTextAreaElement>("textarea");
    expect(nameInput?.disabled).toBe(true);
    expect(topicInput?.disabled).toBe(true);
  });

  it("omits the address subtitle when the room has no canonical alias", async () => {
    await act(async () => {
      root.render(
        <RoomGeneralSettings
          room={makeRoom({
            permalink: "https://matrix.to/#/!room:example.org?via=example.org",
          })}
          permissions={makePermissions()}
          onClose={vi.fn()}
          onReloadPermissions={vi.fn().mockResolvedValue(undefined)}
        />,
      );
    });

    const preview = container.querySelector('[data-testid="room-card-preview"]');
    expect(preview?.textContent).toContain("General Chat");
    expect(preview?.textContent).not.toContain("!room:example.org");
    expect(preview?.textContent).not.toContain("matrix.to");
  });

  it("focuses the Name input instead of Change avatar when clicking Cancel after editing name", async () => {
    await act(async () => {
      root.render(
        <RoomGeneralSettings
          room={makeRoom()}
          permissions={makePermissions()}
          onClose={vi.fn()}
          onReloadPermissions={vi.fn().mockResolvedValue(undefined)}
        />,
      );
    });

    const nameInput = container.querySelector<HTMLInputElement>('input:not([type="file"])')!;
    const avatarButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Change avatar"]',
    )!;

    await act(async () => {
      setControlValue(nameInput, "Renamed Room");
    });

    const cancelButton = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (btn) => btn.textContent?.trim() === "Cancel",
    )!;
    expect(cancelButton.disabled).toBe(false);

    await act(async () => {
      cancelButton.click();
    });

    expect(document.activeElement).toBe(nameInput);
    expect(document.activeElement).not.toBe(avatarButton);
  });
});
