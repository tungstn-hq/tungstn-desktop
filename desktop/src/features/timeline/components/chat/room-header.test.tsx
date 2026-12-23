// @vitest-environment happy-dom

import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launchRoom } from "@/test/launch-fixtures";
import { searchMessagesCommand } from "../../commands/search-messages-command";
import { RoomHeader } from "./room-header";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, options?: { defaultValue?: string; count?: number }) => {
      const value = options?.defaultValue ?? _key;
      return options?.count === undefined ? value : value.replace("{{count}}", String(options.count));
    },
  }),
}));

describe("RoomHeader voice-panel variant", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("renders a compact side-panel header with expandable inline search and close control", async () => {
    const onClosePanel = vi.fn();
    const onSearchClose = vi.fn();
    const onToggleMembers = vi.fn();
    const room = launchRoom({
      client_id: "alice",
      room_id: "!voice:fixture",
      display_name: "Very Long Voice Room Name",
      topic: "Weekly standup notes",
      is_encrypted: true,
    });

    await act(async () => {
      root.render(
        <div data-room-main="">
          <RoomHeader
            room={room}
            variant="voice-panel"
            showMembers={false}
            searchActive={false}
            searchQuery=""
            onToggleMembers={onToggleMembers}
            onOpenSettings={vi.fn()}
            onClosePanel={onClosePanel}
            onSearchQueryChange={vi.fn()}
            onSearchSubmit={vi.fn()}
            onSearchClose={onSearchClose}
            pins={{ open: false, button: createRef<HTMLButtonElement>(), toggle: vi.fn() }}
            threads={{ open: false, button: createRef<HTMLButtonElement>(), toggle: vi.fn(), unreadCount: 2, hasMention: false }}
          />
        </div>,
      );
    });

    expect(container.querySelector("h2")?.textContent).toBe("Chat");
    expect(container.textContent).toContain("Weekly standup notes");
    expect(container.querySelector('[aria-label="End-to-end encrypted room"]')).not.toBeNull();
    expect(container.querySelector('input[data-command-target="message-search"]')).toBeNull();

    // Command shortcut expands the compact search trigger into the inline search field.
    const ctx = { source: "keyboard" as const, activeRoomId: room.room_id, target: null };
    expect(searchMessagesCommand.canRun?.(ctx)).toBe(true);
    await act(async () => {
      await searchMessagesCommand.run(ctx);
    });

    expect(container.querySelector('input[data-command-target="message-search"]')).not.toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Close search"]')!.click();
    });

    expect(onSearchClose).toHaveBeenCalledOnce();
    expect(container.querySelector('input[data-command-target="message-search"]')).toBeNull();

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Hide chat"]')!.click();
    });

    expect(onClosePanel).toHaveBeenCalledOnce();
  });

  it("disables the 1:1 DM call button with a permission message when voice join is denied", async () => {
    const onCallClick = vi.fn();
    const room = launchRoom({
      client_id: "alice",
      room_id: "!dm:fixture",
      display_name: "Bob",
      is_direct: true,
      member_count: 2,
    });

    await act(async () => {
      root.render(
        <RoomHeader
          room={room}
          showMembers={false}
          searchActive={false}
          searchQuery=""
          onToggleMembers={vi.fn()}
          onOpenSettings={vi.fn()}
          onSearchQueryChange={vi.fn()}
          onSearchSubmit={vi.fn()}
          onSearchClose={vi.fn()}
          voiceCallControls={{
            active: false,
            disabled: true,
            permissionDenied: true,
            onClick: onCallClick,
          }}
        />,
      );
    });

    const callButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Your role does not have permission to join voice in this room."]',
    );
    expect(callButton).not.toBeNull();
    expect(callButton?.disabled).toBe(true);
    await act(async () => {
      callButton?.click();
    });
    expect(onCallClick).not.toHaveBeenCalled();
  });
});
