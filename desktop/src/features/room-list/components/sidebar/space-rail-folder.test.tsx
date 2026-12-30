// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { SpaceNotificationSummary, SpaceSummary } from "@/core/types";
import { SpaceRailFolder } from "./space-rail-folder";

vi.mock("@/features/spaces", () => ({
  SpaceContextMenu: ({ children }: { children: React.ReactNode }) => children,
}));

function makeSpace(id: string, name: string): SpaceSummary {
  return {
    client_id: "client-1",
    space_id: id,
    display_name: name,
    order: null,
    avatar_url: null,
    banner_url: null,
    topic: null,
    permalink: null,
    room_version: "10",
    upgrade: {
      predecessor_room_id: null,
      successor_room_id: null,
      successor_reason: null,
    },
    membership: "Joined",
  };
}

function renderFolder({
  childCount,
  isExpanded = false,
  activeSpaceId = null,
  notificationsBySpaceId,
}: {
  childCount: number;
  isExpanded?: boolean;
  activeSpaceId?: string | null;
  notificationsBySpaceId?: Readonly<Partial<Record<string, SpaceNotificationSummary>>>;
}): HTMLDivElement {
  const parent = makeSpace("!parent:example.com", "Parent Space");
  const children = Array.from({ length: childCount }, (_, index) =>
    makeSpace(`!child-${index + 1}:example.com`, `Child ${index + 1}`),
  );
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(SpaceRailFolder, {
        parent,
        children,
        isExpanded,
        activeSpaceId,
        groupUnread: { unread: 0, highlights: 0 },
        unreadBySpaceId: {},
        notificationsBySpaceId,
        onToggle: () => {},
        onOpenSpace: () => {},
      }),
    ),
  );
  return container;
}

describe("SpaceRailFolder", () => {
  it("centers the collapsed 2x2 preview grid symmetrically inside the h-14 w-14 tile", () => {
    const container = renderFolder({
      childCount: 3,
      activeSpaceId: "!parent:example.com",
    });

    const transition = container.querySelector<HTMLElement>(
      '[data-slot="space-rail-folder-transition"]',
    );
    const backdrop = container.querySelector<HTMLElement>(
      '[data-slot="space-rail-folder-container"]',
    );
    const collapsedContent = container.querySelector<HTMLElement>(
      '[data-slot="space-rail-folder-collapsed-content"]',
    );
    const collapsedRow = collapsedContent?.firstElementChild as HTMLElement | null;
    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-slot="space-rail-folder-trigger"]',
    );
    const indicator = collapsedRow?.querySelector<HTMLElement>(
      '[data-slot="rail-state-indicator"]',
    );

    expect(transition?.className).toContain("h-14");
    expect(backdrop?.className).toContain("inset-y-0");
    expect(backdrop?.className).toContain("w-14");

    // Collapsed overlay is anchored to the top h-14 tile and centered via flex
    // without asymmetric top-aligned py-1 padding.
    expect(collapsedContent?.className).toContain("inset-x-0");
    expect(collapsedContent?.className).toContain("top-0");
    expect(collapsedContent?.className).toContain("h-14");
    expect(collapsedContent?.className).toContain("flex");
    expect(collapsedContent?.className).toContain("items-center");
    expect(collapsedContent?.className).not.toContain("inset-0");
    expect(collapsedContent?.className).not.toContain("py-1");

    // Wrapper fills h-14 so both the size-11 trigger and active pill center on the 56x56 tile.
    expect(collapsedRow?.className).toContain("h-full");
    expect(collapsedRow?.className).toContain("w-full");
    expect(collapsedRow?.className).toContain("items-center");
    expect(collapsedRow?.className).toContain("justify-center");
    expect(indicator?.dataset.state).toBe("active");

    // Trigger is a 44x44 2x2 grid with 4px gap (exact 20x20 tracks) and 6px inset on all 4 sides.
    expect(trigger?.className).toContain("grid");
    expect(trigger?.className).toContain("size-11");
    expect(trigger?.className).toContain("grid-cols-2");
    expect(trigger?.className).toContain("grid-rows-2");
    expect(trigger?.className).toContain("gap-1");
    expect(trigger?.className).toContain("p-0");
  });

  it.each([
    {
      childCount: 1,
      expectedIds: ["!parent:example.com", "!child-1:example.com"],
      expectedCorners: ["rounded-tl-sm", "rounded-tr-sm"],
    },
    {
      childCount: 2,
      expectedIds: [
        "!parent:example.com",
        "!child-1:example.com",
        "!child-2:example.com",
      ],
      expectedCorners: ["rounded-tl-sm", "rounded-tr-sm", "rounded-bl-sm"],
    },
    {
      childCount: 3,
      expectedIds: [
        "!parent:example.com",
        "!child-1:example.com",
        "!child-2:example.com",
        "!child-3:example.com",
      ],
      expectedCorners: [
        "rounded-tl-sm",
        "rounded-tr-sm",
        "rounded-bl-sm",
        "rounded-br-sm",
      ],
    },
    {
      childCount: 4,
      expectedIds: [
        "!parent:example.com",
        "!child-1:example.com",
        "!child-2:example.com",
        "!child-3:example.com",
      ],
      expectedCorners: [
        "rounded-tl-sm",
        "rounded-tr-sm",
        "rounded-bl-sm",
        "rounded-br-sm",
      ],
    },
  ])(
    "fills 2x2 grid tracks cleanly without subpixel drift for $childCount child space(s)",
    ({ childCount, expectedIds, expectedCorners }) => {
      const container = renderFolder({ childCount });
      const trigger = container.querySelector<HTMLButtonElement>(
        '[data-slot="space-rail-folder-trigger"]',
      );
      const previews = Array.from(
        trigger?.querySelectorAll<HTMLElement>(
          '[data-slot="space-rail-folder-preview-avatar"]',
        ) ?? [],
      );

      expect(previews.map((node) => node.getAttribute("data-space-id"))).toEqual(
        expectedIds,
      );
      expect(
        previews.every((node) =>
          node.className.includes("flex")
          && node.className.includes("size-full")
          && node.className.includes("min-h-0")
          && node.className.includes("min-w-0")
          && !node.className.includes("size-4.75"),
        ),
      ).toBe(true);
      expect(
        previews.map((node) => node.querySelector('[data-slot="avatar"]')?.className),
      ).toEqual(expectedCorners.map((corner) => expect.stringContaining(corner)));
    },
  );

  it("keeps the collapsed layer anchored at top h-14 while expanded", () => {
    const container = renderFolder({ childCount: 3, isExpanded: true });
    const collapsedContent = container.querySelector<HTMLElement>(
      '[data-slot="space-rail-folder-collapsed-content"]',
    );
    const expandedContent = container.querySelector<HTMLElement>(
      '[data-slot="space-rail-folder"]',
    );

    expect(collapsedContent?.className).toContain("inset-x-0");
    expect(collapsedContent?.className).toContain("top-0");
    expect(collapsedContent?.className).toContain("h-14");
    expect(collapsedContent?.className).toContain("opacity-0");
    expect(expandedContent?.className).toContain("py-1");
    expect(expandedContent?.className).toContain("gap-2");
  });

  it("keeps muted folders and subspaces unbadged and undimmed on the rail", () => {
    const notificationsBySpaceId: Record<string, SpaceNotificationSummary> = {
      "!parent:example.com": { mode: "Muted", joined_room_count: 3, all_default: false },
      "!child-1:example.com": { mode: "AllMessages", joined_room_count: 2, all_default: true },
      "!child-2:example.com": { mode: "Muted", joined_room_count: 1, all_default: false },
    };

    const collapsed = renderFolder({
      childCount: 2,
      isExpanded: false,
      notificationsBySpaceId,
    });
    const trigger = collapsed.querySelector<HTMLButtonElement>(
      '[data-slot="space-rail-folder-trigger"]',
    )!;
    expect(trigger.querySelector('[data-slot="rail-muted-badge"]')).toBeNull();
    expect(
      Array.from(trigger.querySelectorAll('[data-slot="space-rail-folder-preview-avatar"]'))
        .every((node) => !node.className.includes("opacity-55")),
    ).toBe(true);

    const expanded = renderFolder({
      childCount: 2,
      isExpanded: true,
      notificationsBySpaceId,
    });
    const expandedFolder = expanded.querySelector<HTMLElement>(
      '[data-slot="space-rail-folder"]',
    )!;
    const parentButton = expandedFolder.querySelector<HTMLButtonElement>(
      'button[aria-label="Parent Space"]',
    )!;
    const child1Button = expandedFolder.querySelector<HTMLButtonElement>(
      'button[aria-label="Child 1"]',
    )!;
    const child2Button = expandedFolder.querySelector<HTMLButtonElement>(
      'button[aria-label="Child 2"]',
    )!;

    expect(parentButton.querySelector('[data-slot="rail-muted-badge"]')).toBeNull();
    expect(child1Button.querySelector('[data-slot="rail-muted-badge"]')).toBeNull();
    expect(child2Button.querySelector('[data-slot="rail-muted-badge"]')).toBeNull();
  });

  it("renders a two-line hover tooltip with muted status on collapsed folders and expanded subspaces", async () => {
    const parent = makeSpace("!parent:example.com", "Parent Space");
    const children = [makeSpace("!child-1:example.com", "Child 1")];
    const notificationsBySpaceId: Record<string, SpaceNotificationSummary> = {
      "!parent:example.com": { mode: "Muted", joined_room_count: 2, all_default: false },
      "!child-1:example.com": { mode: "MentionsOnly", joined_room_count: 1, all_default: false },
    };
    const mount = document.createElement("div");
    document.body.appendChild(mount);
    const root = createRoot(mount);

    try {
      await act(async () => {
        root.render(
          createElement(
            TooltipProvider,
            null,
            createElement(SpaceRailFolder, {
              parent,
              children,
              isExpanded: false,
              activeSpaceId: null,
              groupUnread: { unread: 0, highlights: 0 },
              unreadBySpaceId: {},
              notificationsBySpaceId,
              onToggle: () => {},
              onOpenSpace: () => {},
            }),
          ),
        );
      });

      const trigger = mount.querySelector<HTMLButtonElement>(
        '[data-slot="space-rail-folder-trigger"]',
      )!;
      await act(async () => {
        trigger.focus();
      });
      await vi.waitFor(() => {
        const tooltip = document.body.querySelector<HTMLElement>('[data-slot="tooltip-content"]');
        expect(tooltip?.textContent).toContain("Parent Space");
        expect(tooltip?.querySelector('[data-slot="space-rail-tooltip-status"]')?.textContent).toBe("Muted");
      });

      await act(async () => {
        root.render(
          createElement(
            TooltipProvider,
            null,
            createElement(SpaceRailFolder, {
              parent,
              children,
              isExpanded: true,
              activeSpaceId: null,
              groupUnread: { unread: 0, highlights: 0 },
              unreadBySpaceId: {},
              notificationsBySpaceId,
              onToggle: () => {},
              onOpenSpace: () => {},
            }),
          ),
        );
      });

      const childButton = mount.querySelector<HTMLButtonElement>(
        '[data-slot="space-rail-folder"] button[aria-label="Child 1"]',
      )!;
      await act(async () => {
        childButton.focus();
      });
      await vi.waitFor(() => {
        const tooltip = document.body.querySelector<HTMLElement>('[data-slot="tooltip-content"]');
        expect(tooltip?.textContent).toContain("Child 1");
        expect(tooltip?.querySelector('[data-slot="space-rail-tooltip-status"]')?.textContent).toBe("Mentions only");
      });
    } finally {
      await act(async () => root.unmount());
      mount.remove();
    }
  });
});
