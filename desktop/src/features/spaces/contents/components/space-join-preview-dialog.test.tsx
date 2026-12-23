// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { SpaceBranchRoom } from "@/core/types";
import { RoomType } from "@/core/types";
import { spacePathKey } from "../model/space-navigation-path";
import type { VisibleSpaceRoomRow } from "../model/visible-space-rows";
import { SpaceJoinPreviewDialog } from "./space-join-preview-dialog";

function previewRow(
  overrides: Partial<SpaceBranchRoom> = {},
): VisibleSpaceRoomRow {
  const rootId = "!parent-space:example.org";
  const roomId = overrides.room_id ?? "!target:example.org";
  const path = [rootId, roomId];
  return {
    kind: "room",
    key: spacePathKey(path),
    room: {
      room_id: roomId,
      canonical_alias: "#target:example.org",
      name: "Target Room",
      display_name: "Target Room",
      topic: null,
      avatar_url: null,
      room_type: RoomType.Default,
      num_joined_members: 42,
      join_rule: "Public",
      allowed_room_ids: [],
      world_readable: false,
      guest_can_join: false,
      is_direct: false,
      children_count: 0,
      membership: "Unknown",
      via: [],
      suggested: false,
      ...overrides,
    },
    parentSpaceId: rootId,
    path,
    level: 1,
    expanded: false,
    expandable: false,
    repeatedAncestor: false,
    depthLimited: false,
  };
}

describe("SpaceJoinPreviewDialog", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as typeof globalThis & {
        IS_REACT_ACT_ENVIRONMENT?: boolean;
      }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  function dialogElement(): HTMLElement {
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    return dialog!;
  }

  function footerButtons(dialog: HTMLElement): HTMLButtonElement[] {
    return Array.from(dialog.querySelectorAll<HTMLButtonElement>("button")).filter(
      (button) => button.dataset.slot !== "dialog-close",
    );
  }

  it.each([
    {
      label: "invite-only room",
      overrides: { join_rule: "Invite" as const },
      expectedAccess: "Invite only",
      expectedNotice: "This room is invite-only. Ask a moderator for an invite.",
      expectedRole: "status",
    },
    {
      label: "invite-only space",
      overrides: {
        join_rule: "Invite" as const,
        room_type: RoomType.Space,
      },
      expectedAccess: "Invite only",
      expectedNotice: "This space is invite-only. Ask a moderator for an invite.",
      expectedRole: "status",
    },
    {
      label: "private room",
      overrides: { join_rule: "Private" as const },
      expectedAccess: "Private",
      expectedNotice: "This room is private and cannot be joined directly.",
      expectedRole: "status",
    },
    {
      label: "ineligible restricted room",
      overrides: {
        join_rule: "Restricted" as const,
        allowed_room_ids: ["!other-space:example.org"],
      },
      expectedAccess: "Restricted",
      expectedNotice: "Joining requires membership in an allowed space or room.",
      expectedRole: "status",
    },
    {
      label: "pending knock request",
      overrides: {
        membership: "Knocked" as const,
        join_rule: "Knock" as const,
      },
      expectedAccess: "Request to join",
      expectedNotice: "Your request to join is pending moderator approval.",
      expectedRole: "status",
    },
    {
      label: "banned room",
      overrides: {
        membership: "Banned" as const,
        join_rule: "Public" as const,
      },
      expectedAccess: "Public",
      expectedNotice: "You are banned from this room.",
      expectedRole: "alert",
    },
    {
      label: "unknown access room",
      overrides: { join_rule: "Unknown" as const },
      expectedAccess: "Limited access",
      expectedNotice:
        "Access details are unavailable, so this room cannot be joined from here.",
      expectedRole: "status",
    },
  ])(
    "renders a read-only notice and a single Close button for $label",
    async ({ overrides, expectedAccess, expectedNotice, expectedRole }) => {
      const onOpenChange = vi.fn();
      const joinedRoomIds = new Set(["!parent-space:example.org"]);

      await act(async () => {
        root.render(
          createElement(SpaceJoinPreviewDialog, {
            clientId: "alice@example.org",
            joinedRoomIds,
            open: true,
            row: previewRow(overrides),
            onJoined: vi.fn(),
            onKnocked: vi.fn(),
            onOpenChange,
          }),
        );
      });

      const dialog = dialogElement();
      expect(dialog.textContent).toContain(expectedAccess);
      expect(dialog.textContent).toContain(expectedNotice);
      expect(dialog.textContent).not.toContain("Unavailable");
      expect(dialog.querySelector(`[role="${expectedRole}"]`)?.textContent).toContain(
        expectedNotice,
      );

      const buttons = footerButtons(dialog);
      expect(buttons.map((button) => button.textContent)).toEqual(["Close"]);
      expect(buttons[0]!.disabled).toBe(false);

      await act(async () => {
        buttons[0]!.click();
      });
      expect(onOpenChange).toHaveBeenCalledWith(false);
    },
  );

  it("shows Cancel and Join for eligible Restricted and KnockRestricted rooms without contradicting Access copy", async () => {
    const joinedRoomIds = new Set(["!parent-space:example.org"]);

    await act(async () => {
      root.render(
        createElement(SpaceJoinPreviewDialog, {
          clientId: "alice@example.org",
          joinedRoomIds,
          open: true,
          row: previewRow({
            join_rule: "Restricted",
            allowed_room_ids: ["!parent-space:example.org"],
          }),
          onJoined: vi.fn(),
          onKnocked: vi.fn(),
          onOpenChange: vi.fn(),
        }),
      );
    });

    let dialog = dialogElement();
    expect(dialog.textContent).toContain("Restricted");
    expect(dialog.querySelector('[role="status"]')).toBeNull();
    expect(footerButtons(dialog).map((button) => button.textContent)).toEqual([
      "Cancel",
      "Join",
    ]);

    await act(async () => {
      root.render(
        createElement(SpaceJoinPreviewDialog, {
          clientId: "alice@example.org",
          joinedRoomIds,
          open: true,
          row: previewRow({
            join_rule: "KnockRestricted",
            allowed_room_ids: ["!parent-space:example.org"],
          }),
          onJoined: vi.fn(),
          onKnocked: vi.fn(),
          onOpenChange: vi.fn(),
        }),
      );
    });

    dialog = dialogElement();
    expect(dialog.textContent).toContain("Restricted");
    expect(dialog.textContent).not.toContain("Restricted or request to join");
    expect(footerButtons(dialog).map((button) => button.textContent)).toEqual([
      "Cancel",
      "Join",
    ]);

    await act(async () => {
      root.render(
        createElement(SpaceJoinPreviewDialog, {
          clientId: "alice@example.org",
          joinedRoomIds,
          open: true,
          row: previewRow({
            join_rule: "KnockRestricted",
            allowed_room_ids: ["!other-space:example.org"],
          }),
          onJoined: vi.fn(),
          onKnocked: vi.fn(),
          onOpenChange: vi.fn(),
        }),
      );
    });

    dialog = dialogElement();
    expect(dialog.textContent).toContain("Restricted or request to join");
    expect(footerButtons(dialog).map((button) => button.textContent)).toEqual([
      "Cancel",
      "Request to join",
    ]);
  });

  it("keeps long multi-paragraph topics scrollable with preserved line breaks inside a flex-column dialog", async () => {
    const longTopic = [
      "Welcome to Lounge of nibbana.jp.",
      "",
      "Rule 1: Be kind and respectful.",
      "Rule 2: Keep discussions on topic.",
      ...Array.from(
        { length: 20 },
        (_, index) => `Paragraph ${index + 1}: Detailed community guideline line.`,
      ),
    ].join("\n");

    await act(async () => {
      root.render(
        createElement(SpaceJoinPreviewDialog, {
          clientId: "alice@example.org",
          open: true,
          row: previewRow({ topic: longTopic }),
          onJoined: vi.fn(),
          onKnocked: vi.fn(),
          onOpenChange: vi.fn(),
        }),
      );
    });

    const dialog = dialogElement();
    expect(dialog.className).toContain("flex");
    expect(dialog.className).toContain("flex-col");
    expect(dialog.className).toContain("overflow-hidden");
    expect(dialog.className).toContain("max-h-[calc(100dvh-2rem)]");

    const topicEl = Array.from(dialog.querySelectorAll("p")).find((el) =>
      el.textContent?.includes("Welcome to Lounge of nibbana.jp."),
    );
    expect(topicEl).not.toBeUndefined();
    expect(topicEl!.className).toContain("whitespace-pre-wrap");
    expect(topicEl!.className).toContain("wrap-anywhere");

    const scrollBody = topicEl!.parentElement;
    expect(scrollBody?.className).toContain("min-h-0");
    expect(scrollBody?.className).toContain("flex-1");
    expect(scrollBody?.className).toContain("overflow-y-auto");

    expect(footerButtons(dialog).map((button) => button.textContent)).toEqual([
      "Cancel",
      "Join",
    ]);
  });
});
