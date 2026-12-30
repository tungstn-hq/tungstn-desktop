// @vitest-environment happy-dom

import {
  createElement,
  createRef,
  useEffect,
  useState,
  type RefObject,
} from "react";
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
import type {
  RoomSummary,
  SpaceBranchRoom,
  SpaceBranchSnapshot,
  SpaceSummary,
} from "@/core/types";
import { RoomType } from "@/core/types";
import { spaceUnreadKey, useNotificationStore } from "@/stores/notification-store";
import { launchRoom } from "@/test/launch-fixtures";
import {
  SpaceContentsController,
  type SpaceBranchApi,
  type SpaceContentsControllerSnapshot,
} from "../controller/space-contents-controller";
import {
  buildSpaceUpgradeLookup,
  type OutdatedSpaceChild,
  type SpaceUpgradeLookup,
} from "../model/space-room-upgrades";
import type { VisibleSpaceRoomRow } from "../model/visible-space-rows";
import { spacePathKey } from "../model/space-navigation-path";
import { SpaceContentsSurface } from "./space-contents-surface";

function room(
  roomId: string,
  name: string,
  roomType: SpaceBranchRoom["room_type"] = RoomType.Default,
  membership: SpaceBranchRoom["membership"] = "Joined",
  overrides: Partial<SpaceBranchRoom> = {},
): SpaceBranchRoom {
  return {
    room_id: roomId,
    canonical_alias: null,
    name,
    display_name: name,
    topic: null,
    avatar_url: null,
    room_type: roomType,
    num_joined_members: 2,
    join_rule: "Public",
    allowed_room_ids: [],
    world_readable: true,
    guest_can_join: false,
    is_direct: false,
    children_count: roomType === RoomType.Space ? 1 : 0,
    membership,
    via: [],
    suggested: false,
    ...overrides,
  };
}

function branch(
  branchId: string,
  rooms: SpaceBranchRoom[],
  endReached = true,
): SpaceBranchSnapshot {
  return {
    client_id: "alice@example.org",
    branch_id: branchId,
    space_id: branchId,
    revision: 0,
    space: room(branchId, "Engineering", RoomType.Space),
    rooms,
    pagination: { Idle: { end_reached: endReached } },
  };
}

function SurfaceHarness({
  canEditChildren,
  controller,
  fallbackJoinedRows,
  initialSnapshot,
  joinedRoomIds,
  joinedRoomsById,
  joinedSpacesById,
  onAdd = vi.fn(),
  onOpenPreview,
  onOpenRoom = vi.fn(),
  onOpenSpace = vi.fn(),
  onUpdateOutdatedLinks,
  scrollContainerRef,
  upgradeLookup,
}: {
  canEditChildren?: boolean;
  controller: SpaceContentsController;
  fallbackJoinedRows?: VisibleSpaceRoomRow[];
  initialSnapshot: SpaceContentsControllerSnapshot;
  joinedRoomIds?: ReadonlySet<string>;
  joinedRoomsById?: ReadonlyMap<string, RoomSummary>;
  joinedSpacesById?: ReadonlyMap<string, SpaceSummary>;
  onAdd?: (() => void) | null;
  onOpenPreview: (
    row: VisibleSpaceRoomRow,
    returnFocusElement: HTMLDivElement | null,
  ) => void;
  onOpenRoom?: (roomId: string) => void;
  onOpenSpace?: (row: VisibleSpaceRoomRow) => void;
  onUpdateOutdatedLinks?: (
    targets: readonly OutdatedSpaceChild[],
  ) => Promise<Map<string, string>>;
  scrollContainerRef?: RefObject<HTMLElement | null>;
  upgradeLookup?: SpaceUpgradeLookup | null;
}) {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  useEffect(() => controller.subscribe(setSnapshot), [controller]);
  return (
    <SpaceContentsSurface
      canEditChildren={canEditChildren}
      clientId="alice@example.org"
      controller={controller}
      fallbackJoinedRows={fallbackJoinedRows}
      joinedRoomIds={joinedRoomIds}
      joinedRoomsById={joinedRoomsById}
      joinedSpacesById={joinedSpacesById}
      navigationPath={[
        {
          clientId: "alice@example.org",
          spaceId: "!engineering:example.org",
          displayName: "Engineering",
        },
      ]}
      scrollContainerRef={scrollContainerRef}
      snapshot={snapshot}
      upgradeLookup={upgradeLookup}
      onAdd={onAdd}
      onNavigateBreadcrumb={vi.fn()}
      onOpenPreview={onOpenPreview}
      onOpenRoom={onOpenRoom}
      onOpenSpace={onOpenSpace}
      onUpdateOutdatedLinks={onUpdateOutdatedLinks}
    />
  );
}

function fallbackRow(
  rootId: string,
  roomId: string,
  name: string,
  roomType: SpaceBranchRoom["room_type"] = RoomType.Default,
): VisibleSpaceRoomRow {
  const path = [rootId, roomId];
  return {
    kind: "room",
    key: spacePathKey(path),
    room: room(roomId, name, roomType, "Joined"),
    parentSpaceId: rootId,
    path,
    level: 1,
    expanded: false,
    expandable: false,
    repeatedAncestor: false,
    depthLimited: false,
  };
}

describe("SpaceContentsSurface", () => {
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

  it("renders one ARIA tree and expands a joined subspace in SDK order", async () => {
    const rootId = "!engineering:example.org";
    const platformId = "!platform:example.org";
    const snapshots: Record<string, SpaceBranchSnapshot> = {
      [rootId]: branch(rootId, [
        room("!general:example.org", "General"),
        room(platformId, "Platform", RoomType.Space),
      ]),
      [platformId]: branch(platformId, [
        room("!releases:example.org", "Releases"),
      ]),
    };
    const api: SpaceBranchApi = {
      open: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      snapshot: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      paginate: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      reset: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      close: vi.fn(async () => undefined),
    };
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });
    await controller.open();

    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          controller,
          initialSnapshot: controller.getSnapshot(),
          onOpenPreview: vi.fn(),
        }),
      );
    });

    expect(container.querySelectorAll('[role="tree"]')).toHaveLength(1);
    expect(
      [...container.querySelectorAll('[role="treeitem"]')].map(
        (element) => element.textContent,
      ),
    ).toEqual([
      expect.stringContaining("General"),
      expect.stringContaining("Platform"),
    ]);
    expect(container.textContent).not.toContain("Subspaces");
    expect(
      container.querySelector('[role="treeitem"]')?.className,
    ).toContain("motion-reduce:transition-none");

    const expand = [...container.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Expand Platform",
    );
    await act(async () => {
      expand?.click();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Releases");
    const releases = [...container.querySelectorAll('[role="treeitem"]')].find(
      (element) => element.textContent?.includes("Releases"),
    );
    expect(releases?.getAttribute("aria-level")).toBe("2");
  });

  it("routes an unjoined row to preview instead of a joined destination", async () => {
    const rootId = "!engineering:example.org";
    const partner = room(
      "!partner:example.org",
      "Partner Space",
      RoomType.Space,
      "Unknown",
    );
    const snapshot = branch(rootId, [partner]);
    const api: SpaceBranchApi = {
      open: vi.fn(async () => snapshot),
      snapshot: vi.fn(async () => snapshot),
      paginate: vi.fn(async () => snapshot),
      reset: vi.fn(async () => snapshot),
      close: vi.fn(async () => undefined),
    };
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });
    const onOpenPreview = vi.fn<
      (
        row: VisibleSpaceRoomRow,
        returnFocusElement: HTMLDivElement | null,
      ) => void
    >();
    await controller.open();

    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          controller,
          initialSnapshot: controller.getSnapshot(),
          onOpenPreview,
        }),
      );
    });

    const joinButton = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Join",
    );
    await act(async () => joinButton?.click());

    expect(onOpenPreview).toHaveBeenCalledTimes(1);
    expect(onOpenPreview.mock.calls[0]?.[0].room).toEqual(partner);
    expect(onOpenPreview.mock.calls[0]?.[1]).toBe(
      container.querySelector('[role="treeitem"]'),
    );
  });

  it("supports roving keyboard focus through expanded branches", async () => {
    const rootId = "!engineering:example.org";
    const platformId = "!platform:example.org";
    const snapshots: Record<string, SpaceBranchSnapshot> = {
      [rootId]: branch(rootId, [
        room("!general:example.org", "General"),
        room(platformId, "Platform", RoomType.Space),
      ]),
      [platformId]: branch(platformId, [
        room("!releases:example.org", "Releases"),
      ]),
    };
    const api: SpaceBranchApi = {
      open: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      snapshot: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      paginate: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      reset: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      close: vi.fn(async () => undefined),
    };
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });
    const onOpenRoom = vi.fn();
    await controller.open();

    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          controller,
          initialSnapshot: controller.getSnapshot(),
          onOpenPreview: vi.fn(),
          onOpenRoom,
        }),
      );
    });

    const general = container.querySelectorAll<HTMLElement>(
      '[role="treeitem"]',
    )[0]!;
    await act(async () => {
      general.focus();
    });
    await act(async () => {
      general.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
      );
      await Promise.resolve();
    });
    const platform = container.querySelectorAll<HTMLElement>(
      '[role="treeitem"]',
    )[1]!;
    expect(document.activeElement).toBe(platform);

    await act(async () => {
      platform.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(container.textContent).toContain("Releases");

    await act(async () => {
      platform.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
      await Promise.resolve();
    });
    const releases = [...container.querySelectorAll<HTMLElement>(
      '[role="treeitem"]',
    )].find((element) => element.textContent?.includes("Releases"))!;
    expect(document.activeElement).toBe(releases);

    await act(async () => {
      releases.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(platform);

    await act(async () => {
      general.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });
    expect(onOpenRoom).toHaveBeenCalledWith("!general:example.org");
  });

  it("supports Home, End, and Space keys without hijacking Space on child buttons", async () => {
    const rootId = "!engineering:example.org";
    const platformId = "!platform:example.org";
    const snapshots: Record<string, SpaceBranchSnapshot> = {
      [rootId]: branch(rootId, [
        room("!general:example.org", "General"),
        room("!voice:example.org", "Lounge", RoomType.VoipRoom),
        room(platformId, "Platform", RoomType.Space),
      ]),
      [platformId]: branch(platformId, []),
    };
    const api: SpaceBranchApi = {
      open: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      snapshot: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      paginate: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      reset: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      close: vi.fn(async () => undefined),
    };
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });
    const onOpenRoom = vi.fn();
    const onOpenSpace = vi.fn();
    await controller.open();

    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          controller,
          initialSnapshot: controller.getSnapshot(),
          onOpenPreview: vi.fn(),
          onOpenRoom,
          onOpenSpace,
        }),
      );
    });

    const rows = container.querySelectorAll<HTMLElement>('[role="treeitem"]');
    await act(async () => {
      rows[0]!.focus();
    });

    await act(async () => {
      rows[0]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "End", bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(rows[2]);

    await act(async () => {
      rows[2]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(rows[0]);

    await act(async () => {
      rows[0]!.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", bubbles: true }),
      );
    });
    expect(onOpenRoom).toHaveBeenCalledWith("!general:example.org");

    const expandButton = Array.from(container.querySelectorAll("button")).find(
      (button) => button.getAttribute("aria-label") === "Expand Platform",
    );
    expect(expandButton).not.toBeUndefined();
    await act(async () => {
      expandButton!.focus();
      expandButton!.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", bubbles: true }),
      );
    });
    expect(onOpenSpace).not.toHaveBeenCalled();
  });

  it("hides filter tabs and expand column in flat spaces, drops raw room IDs, and softens joined Open actions", async () => {
    const rootId = "!engineering:example.org";
    const snapshot = branch(rootId, [
      room("!general:example.org", "General", RoomType.Default, "Joined"),
      room("!lounge:example.org", "Voice Lounge", RoomType.VoipRoom, "Unknown", {
        topic: "Drop-in audio",
      }),
      room("!invite:example.org", "Secret Project", RoomType.Default, "Invited", {
        canonical_alias: "#secret:example.org",
      }),
      room("!locked:example.org", "Private Room", RoomType.Default, "Unknown", {
        join_rule: "Invite",
      }),
    ]);
    const api: SpaceBranchApi = {
      open: vi.fn(async () => snapshot),
      snapshot: vi.fn(async () => snapshot),
      paginate: vi.fn(async () => snapshot),
      reset: vi.fn(async () => snapshot),
      close: vi.fn(async () => undefined),
    };
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });
    await controller.open();

    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          controller,
          initialSnapshot: controller.getSnapshot(),
          onOpenPreview: vi.fn(),
        }),
      );
    });

    // No duplicate header Add button when space has items.
    expect(container.textContent).not.toContain("Add room or space");

    // Flat space hides filter tabs, titles the section "Rooms", and uses SearchField with clean copy.
    expect(container.querySelector('[role="group"]')).toBeNull();
    expect(container.querySelector("h2")?.textContent).toBe("Rooms");
    const searchInput = container.querySelector<HTMLInputElement>('input[role="searchbox"]');
    expect(searchInput?.placeholder).toBe("Search rooms");

    // Flat space allocates no expand buttons or disabled chevron placeholders.
    const expandButtons = Array.from(container.querySelectorAll("button")).filter(
      (button) => button.getAttribute("aria-label")?.startsWith("Expand "),
    );
    expect(expandButtons).toHaveLength(0);

    // Subtitles drop raw room_id fallback when topic and canonical_alias are absent.
    const rows = Array.from(container.querySelectorAll<HTMLElement>('[role="treeitem"]'));
    expect(rows[0]!.textContent).not.toContain("!general:example.org");
    expect(rows[0]!.querySelector("p")).toBeNull();
    expect(rows[1]!.querySelector("p")?.textContent).toBe("Drop-in audio");
    expect(rows[2]!.querySelector("p")?.textContent).toBe("#secret:example.org");

    // Compact row height and cursor styling (all rows are clickable to open destination or preview).
    expect(rows[0]!.className).toContain("min-h-14");
    expect(rows[0]!.className).toContain("cursor-pointer");
    expect(rows[3]!.className).toContain("cursor-pointer");
    expect(rows[3]!.querySelector("button")).toBeNull();
    expect(rows[3]!.textContent).toContain("Invite only");
    expect(rows[3]!.textContent).not.toContain("Unavailable");

    // Joined Open is softened to ghost; Join is primary; View invite is secondary.
    const openBtn = Array.from(rows[0]!.querySelectorAll("button")).find(
      (button) => button.textContent === "Open",
    );
    expect(openBtn?.className).not.toContain("border-border");
    const joinBtn = Array.from(rows[1]!.querySelectorAll("button")).find(
      (button) => button.textContent === "Join",
    );
    expect(joinBtn?.className).toContain("text-primary-foreground");
    const inviteBtn = Array.from(rows[2]!.querySelectorAll("button")).find(
      (button) => button.textContent === "View invite",
    );
    expect(inviteBtn?.className).toContain("bg-secondary");

    // SearchField empty state uses clean non-jargon copy and clear button resets query.
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
      )?.set;
      valueSetter?.call(searchInput, "zzz-no-match");
      searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("No matching rooms or spaces.");
    expect(container.textContent).not.toContain("No loaded contents match");

    const clearBtn = Array.from(container.querySelectorAll("button")).find(
      (button) => button.getAttribute("aria-label") === "Clear search",
    );
    expect(clearBtn).not.toBeUndefined();
    await act(async () => {
      clearBtn!.click();
    });
    expect(searchInput?.value).toBe("");
    expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(4);
  });

  it("uses a non-interactive spacer for leaf rows when expandable subspaces exist and keeps empty-state Add CTA", async () => {
    const rootId = "!engineering:example.org";
    const populatedSnapshot = branch(rootId, [
      room("!general:example.org", "General"),
      room("!platform:example.org", "Platform", RoomType.Space),
    ]);
    const api: SpaceBranchApi = {
      open: vi.fn(async () => populatedSnapshot),
      snapshot: vi.fn(async () => populatedSnapshot),
      paginate: vi.fn(async () => populatedSnapshot),
      reset: vi.fn(async () => populatedSnapshot),
      close: vi.fn(async () => undefined),
    };
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });
    await controller.open();

    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          controller,
          initialSnapshot: controller.getSnapshot(),
          onOpenPreview: vi.fn(),
        }),
      );
    });

    // Subspace present => filter group shown and heading is "Contents".
    expect(container.querySelector('[role="group"]')).not.toBeNull();
    expect(container.querySelector("h2")?.textContent).toBe("Contents");
    expect(
      container.querySelector<HTMLInputElement>('input[role="searchbox"]')?.placeholder,
    ).toBe("Search rooms and spaces");

    // Leaf row gets a non-interactive w-7 spacer instead of a disabled Expand button.
    const generalRow = container.querySelectorAll<HTMLElement>('[role="treeitem"]')[0]!;
    expect(
      generalRow.querySelector('button[aria-label="Expand General"]'),
    ).toBeNull();
    expect(
      generalRow.querySelector('span[aria-hidden="true"].w-7'),
    ).not.toBeNull();

    // Empty space retains the labeled Add CTA.
    const emptySnapshot = branch(rootId, []);
    const emptyApi: SpaceBranchApi = {
      open: vi.fn(async () => emptySnapshot),
      snapshot: vi.fn(async () => emptySnapshot),
      paginate: vi.fn(async () => emptySnapshot),
      reset: vi.fn(async () => emptySnapshot),
      close: vi.fn(async () => undefined),
    };
    const emptyController = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api: emptyApi,
    });
    const onAdd = vi.fn();
    await emptyController.open();

    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          controller: emptyController,
          initialSnapshot: emptyController.getSnapshot(),
          onAdd,
          onOpenPreview: vi.fn(),
        }),
      );
    });

    const addFirstBtn = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("Add the first room or space"),
    );
    expect(addFirstBtn).not.toBeUndefined();
    await act(async () => {
      addFirstBtn!.click();
    });
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it("keeps filter tabs and Contents heading stable during pagination and paginationError", async () => {
    const rootId = "!engineering:example.org";
    const firstPage = branch(
      rootId,
      [room("!general:example.org", "General")],
      false,
    );
    let rejectPaginate: ((error: Error) => void) | null = null;
    const api: SpaceBranchApi = {
      open: vi.fn(async () => firstPage),
      snapshot: vi.fn(async () => firstPage),
      paginate: vi.fn(
        () =>
          new Promise<SpaceBranchSnapshot>((_resolve, reject) => {
            rejectPaginate = reject;
          }),
      ),
      reset: vi.fn(async () => firstPage),
      close: vi.fn(async () => undefined),
    };
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });
    await controller.open();

    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          controller,
          initialSnapshot: controller.getSnapshot(),
          onOpenPreview: vi.fn(),
        }),
      );
    });

    const loadMoreBtn = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent?.includes("Load more"),
    );
    expect(loadMoreBtn).not.toBeUndefined();

    // During "paginating", filter tabs and Contents heading remain visible.
    await act(async () => {
      loadMoreBtn!.click();
      await Promise.resolve();
    });
    expect(container.querySelector('[role="group"]')).not.toBeNull();
    expect(container.querySelector("h2")?.textContent).toBe("Contents");
    expect(
      container.querySelector<HTMLInputElement>('input[role="searchbox"]')?.placeholder,
    ).toBe("Search rooms and spaces");

    // On "paginationError", filter tabs and Contents heading still remain visible.
    await act(async () => {
      rejectPaginate?.(new Error("Network offline"));
      await Promise.resolve();
    });
    expect(container.querySelector('[role="group"]')).not.toBeNull();
    expect(container.querySelector("h2")?.textContent).toBe("Contents");
  });

  it("falls back roving tabIndex to the first visible row when the focused row is filtered out", async () => {
    const rootId = "!engineering:example.org";
    const snapshot = branch(rootId, [
      room("!general:example.org", "General"),
      room("!platform:example.org", "Platform", RoomType.Space),
    ]);
    const api: SpaceBranchApi = {
      open: vi.fn(async () => snapshot),
      snapshot: vi.fn(async () => snapshot),
      paginate: vi.fn(async () => snapshot),
      reset: vi.fn(async () => snapshot),
      close: vi.fn(async () => undefined),
    };
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });
    await controller.open();

    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          controller,
          initialSnapshot: controller.getSnapshot(),
          onOpenPreview: vi.fn(),
        }),
      );
    });

    const platformRow = container.querySelectorAll<HTMLElement>('[role="treeitem"]')[1]!;
    await act(async () => {
      platformRow.focus();
    });
    expect(platformRow.tabIndex).toBe(0);

    const roomsFilterBtn = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="group"] button'),
    ).find((button) => button.textContent === "Rooms");
    expect(roomsFilterBtn).not.toBeUndefined();
    await act(async () => {
      roomsFilterBtn!.click();
    });

    const visibleRows = Array.from(
      container.querySelectorAll<HTMLElement>('[role="treeitem"]'),
    );
    expect(visibleRows).toHaveLength(1);
    expect(visibleRows[0]!.tabIndex).toBe(0);
  });

  it("hides filter tabs during initial root loading and root error when there are no subspaces", async () => {
    const rootId = "!engineering:example.org";
    let rejectOpen: ((error: Error) => void) | null = null;
    const api: SpaceBranchApi = {
      open: vi.fn(
        () =>
          new Promise<SpaceBranchSnapshot>((_resolve, reject) => {
            rejectOpen = reject;
          }),
      ),
      snapshot: vi.fn(async () => branch(rootId, [])),
      paginate: vi.fn(async () => branch(rootId, [])),
      reset: vi.fn(async () => branch(rootId, [])),
      close: vi.fn(async () => undefined),
    };
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });
    const openPromise = controller.open();

    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          controller,
          initialSnapshot: controller.getSnapshot(),
          onOpenPreview: vi.fn(),
        }),
      );
    });

    // Loading with no fallback renders skeleton and hides All | Rooms | Spaces tabs.
    expect(container.querySelector('[aria-label="Loading contents"]')).not.toBeNull();
    expect(container.querySelector('[role="group"]')).toBeNull();

    // Root error with no fallback shows full error + Retry and still hides filter tabs.
    await act(async () => {
      rejectOpen?.(new Error("Request timed out"));
      await openPromise;
    });
    expect(container.textContent).toContain("Request timed out");
    expect(container.querySelector('[role="group"]')).toBeNull();
  });

  it("renders local joined fallback rows immediately during loading, handles rootError inline, transitions seamlessly to server rows, and preserves authoritative empty state", async () => {
    const rootId = "!engineering:example.org";
    let resolveOpen: ((snapshot: SpaceBranchSnapshot) => void) | null = null;
    let rejectOpen: ((error: Error) => void) | null = null;
    let resolveReset: ((snapshot: SpaceBranchSnapshot) => void) | null = null;
    const api: SpaceBranchApi = {
      open: vi.fn(
        () =>
          new Promise<SpaceBranchSnapshot>((resolve, reject) => {
            resolveOpen = resolve;
            rejectOpen = reject;
          }),
      ),
      snapshot: vi.fn(async () => branch(rootId, [])),
      paginate: vi.fn(async () => branch(rootId, [])),
      reset: vi.fn(
        () =>
          new Promise<SpaceBranchSnapshot>((resolve) => {
            resolveReset = resolve;
          }),
      ),
      close: vi.fn(async () => undefined),
    };
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });
    const fallbackRows = [
      fallbackRow(rootId, "!general:example.org", "General"),
      fallbackRow(rootId, "!platform:example.org", "Platform", RoomType.Space),
    ];
    const onOpenRoom = vi.fn();
    const onOpenSpace = vi.fn();
    const openPromise = controller.open();

    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          controller,
          fallbackJoinedRows: fallbackRows,
          initialSnapshot: controller.getSnapshot(),
          onOpenPreview: vi.fn(),
          onOpenRoom,
          onOpenSpace,
        }),
      );
    });

    // Fallback joined rows render immediately with a subtle loading footer.
    expect(container.querySelector('[aria-label="Loading contents"]')).toBeNull();
    expect(
      [...container.querySelectorAll('[role="treeitem"]')].map((el) => el.textContent),
    ).toEqual([
      expect.stringContaining("General"),
      expect.stringContaining("Platform"),
    ]);
    expect(container.querySelector('[role="status"]')?.textContent).toContain(
      "Loading more rooms from server",
    );

    // Fallback rows are interactive immediately (open room + open subspace).
    const rowsDuringLoad = container.querySelectorAll<HTMLElement>('[role="treeitem"]');
    await act(async () => {
      rowsDuringLoad[0]!.click();
      rowsDuringLoad[1]!.click();
    });
    expect(onOpenRoom).toHaveBeenCalledWith("!general:example.org");
    expect(onOpenSpace).toHaveBeenCalledWith(fallbackRows[1]);

    // When /hierarchy errors, fallback rows stay rendered with a calm inline banner + Retry.
    await act(async () => {
      rejectOpen?.(new Error("Request timed out"));
      await openPromise;
    });
    expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(2);
    const alertBanner = container.querySelector('[role="alert"]');
    expect(alertBanner?.textContent).toContain("Couldn't load discoverable rooms");
    expect(alertBanner?.textContent).toContain("Request timed out");

    const retryBtn = Array.from(alertBanner?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent?.includes("Retry"),
    );
    expect(retryBtn).not.toBeUndefined();
    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
    });
    expect(api.reset).toHaveBeenCalledWith("alice@example.org", rootId);

    // Once /hierarchy resolves with authoritative rooms, server rows take over seamlessly.
    await act(async () => {
      resolveReset?.(
        branch(rootId, [
          room("!general:example.org", "General"),
          room("!discoverable:example.org", "Public Discoverable", RoomType.Default, "Unknown"),
        ]),
      );
      await Promise.resolve();
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(
      [...container.querySelectorAll('[role="treeitem"]')].map((el) => el.textContent),
    ).toEqual([
      expect.stringContaining("General"),
      expect.stringContaining("Public Discoverable"),
    ]);

    // Authoritative empty server response preserves the empty state even with local fallback rows.
    const emptyController = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api: {
        open: vi.fn(async () => branch(rootId, [])),
        snapshot: vi.fn(async () => branch(rootId, [])),
        paginate: vi.fn(async () => branch(rootId, [])),
        reset: vi.fn(async () => branch(rootId, [])),
        close: vi.fn(async () => undefined),
      },
    });
    await emptyController.open();
    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          controller: emptyController,
          fallbackJoinedRows: fallbackRows,
          initialSnapshot: emptyController.getSnapshot(),
          onAdd: vi.fn(),
          onOpenPreview: vi.fn(),
        }),
      );
    });
    expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(0);
    expect(container.textContent).toContain("Add the first room or space");
    expect(resolveOpen).not.toBeNull();
  });

  it("auto-paginates root loadMore via IntersectionObserver only during normal browsing and keeps nested branches and paginationError manual", async () => {
    const rootId = "!engineering:example.org";
    const platformId = "!platform:example.org";

    interface ObserverRecord {
      callback: IntersectionObserverCallback;
      options: IntersectionObserverInit | undefined;
      observed: Element[];
      disconnected: boolean;
    }

    const observers: ObserverRecord[] = [];
    const originalIntersectionObserver = globalThis.IntersectionObserver;

    class MockIntersectionObserver implements IntersectionObserver {
      readonly root: Element | Document | null;
      readonly rootMargin: string;
      readonly thresholds: ReadonlyArray<number> = [0];
      private readonly record: ObserverRecord;

      constructor(
        callback: IntersectionObserverCallback,
        options?: IntersectionObserverInit,
      ) {
        this.root = options?.root ?? null;
        this.rootMargin = options?.rootMargin ?? "0px";
        this.record = {
          callback,
          options,
          observed: [],
          disconnected: false,
        };
        observers.push(this.record);
      }

      observe(target: Element): void {
        this.record.observed.push(target);
      }

      unobserve(): void {}

      disconnect(): void {
        this.record.disconnected = true;
      }

      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }

    globalThis.IntersectionObserver = MockIntersectionObserver;
    try {
      const page1 = branch(
        rootId,
        [
          room("!general:example.org", "General"),
          room(platformId, "Platform", RoomType.Space),
        ],
        false,
      );
      const page2 = branch(
        rootId,
        [
          room("!general:example.org", "General"),
          room(platformId, "Platform", RoomType.Space),
          room("!ops:example.org", "Ops"),
        ],
        false,
      );
      const nestedPage1 = branch(
        platformId,
        [room("!releases:example.org", "Releases")],
        false,
      );

      let paginateCalls = 0;
      const api: SpaceBranchApi = {
        open: vi.fn(async (_clientId, branchId) =>
          branchId === platformId ? nestedPage1 : page1,
        ),
        snapshot: vi.fn(async (_clientId, branchId) =>
          branchId === platformId ? nestedPage1 : page1,
        ),
        paginate: vi.fn(async (_clientId, branchId) => {
          if (branchId === platformId) return nestedPage1;
          paginateCalls += 1;
          if (paginateCalls === 1) return page2;
          throw new Error("Request timed out");
        }),
        reset: vi.fn(async () => page1),
        close: vi.fn(async () => undefined),
      };
      const controller = new SpaceContentsController({
        clientId: "alice@example.org",
        rootSpaceId: rootId,
        api,
      });
      await controller.open();

      const scrollHost = document.createElement("div");
      const radixViewport = document.createElement("div");
      radixViewport.setAttribute("data-radix-scroll-area-viewport", "");
      scrollHost.appendChild(radixViewport);
      const scrollContainerRef = createRef<HTMLDivElement>();
      scrollContainerRef.current = scrollHost;

      await act(async () => {
        root.render(
          createElement(SurfaceHarness, {
            controller,
            initialSnapshot: controller.getSnapshot(),
            onOpenPreview: vi.fn(),
            scrollContainerRef,
          }),
        );
      });

      // Observes root loadMore row with resolved viewport and 240px rootMargin.
      expect(observers).toHaveLength(1);
      expect(observers[0]!.options).toEqual({
        root: radixViewport,
        rootMargin: "240px 0px",
      });
      expect(observers[0]!.observed).toHaveLength(1);
      expect(observers[0]!.observed[0]!.textContent).toContain("Load more");

      // Typing a search query disconnects the observer and suppresses auto-pagination.
      const searchInput = container.querySelector<HTMLInputElement>('input[role="searchbox"]')!;
      await act(async () => {
        const valueSetter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )?.set;
        valueSetter?.call(searchInput, "gen");
        searchInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(observers[0]!.disconnected).toBe(true);
      expect(api.paginate).not.toHaveBeenCalled();

      // Clearing search resumes observation; filtering by Rooms suppresses it again.
      const clearBtn = Array.from(container.querySelectorAll("button")).find(
        (button) => button.getAttribute("aria-label") === "Clear search",
      )!;
      await act(async () => {
        clearBtn.click();
      });
      expect(observers).toHaveLength(2);
      expect(observers[1]!.disconnected).toBe(false);

      const roomsFilterBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="group"] button'),
      ).find((button) => button.textContent === "Rooms")!;
      await act(async () => {
        roomsFilterBtn.click();
      });
      expect(observers[1]!.disconnected).toBe(true);

      const allFilterBtn = Array.from(
        container.querySelectorAll<HTMLButtonElement>('[role="group"] button'),
      ).find((button) => button.textContent === "All")!;
      await act(async () => {
        allFilterBtn.click();
      });
      expect(observers).toHaveLength(3);

      // Expand nested subspace with its own loadMore -> observer still ONLY observes root loadMore.
      const expandBtn = Array.from(container.querySelectorAll("button")).find(
        (button) => button.getAttribute("aria-label") === "Expand Platform",
      )!;
      await act(async () => {
        expandBtn.click();
        await Promise.resolve();
      });
      const activeObserver = observers.at(-1)!;
      expect(activeObserver.observed).toHaveLength(1);
      expect(
        container.querySelectorAll("button").length,
      ).toBeGreaterThan(0);

      // Intersecting root loadMore triggers paginate(rootId) automatically (never paginate(platformId)).
      await act(async () => {
        activeObserver.callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
        await Promise.resolve();
      });
      expect(api.paginate).toHaveBeenCalledTimes(1);
      expect(api.paginate).toHaveBeenCalledWith("alice@example.org", rootId);
      expect(container.textContent).toContain("Ops");

      // Second intersection triggers paginationError -> no observer created for paginationError (no auto-retry).
      const afterPage2Observer = observers.at(-1)!;
      expect(afterPage2Observer.disconnected).toBe(false);
      await act(async () => {
        afterPage2Observer.callback(
          [{ isIntersecting: true } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
        await Promise.resolve();
      });
      expect(api.paginate).toHaveBeenCalledTimes(2);
      expect(container.textContent).toContain("Request timed out");
      const countAfterError = observers.length;
      expect(observers.at(-1)!.disconnected).toBe(true);
      expect(observers.length).toBe(countAfterError);
    } finally {
      globalThis.IntersectionObserver = originalIntersectionObserver;
    }
  });

  it("gracefully keeps manual Load more working when IntersectionObserver is unavailable", async () => {
    const rootId = "!engineering:example.org";
    const originalIntersectionObserver = globalThis.IntersectionObserver;
    // @ts-expect-error simulating environment without IntersectionObserver
    globalThis.IntersectionObserver = undefined;
    try {
      const page1 = branch(
        rootId,
        [room("!general:example.org", "General")],
        false,
      );
      const page2 = branch(
        rootId,
        [
          room("!general:example.org", "General"),
          room("!ops:example.org", "Ops"),
        ],
        true,
      );
      const api: SpaceBranchApi = {
        open: vi.fn(async () => page1),
        snapshot: vi.fn(async () => page1),
        paginate: vi.fn(async () => page2),
        reset: vi.fn(async () => page1),
        close: vi.fn(async () => undefined),
      };
      const controller = new SpaceContentsController({
        clientId: "alice@example.org",
        rootSpaceId: rootId,
        api,
      });
      await controller.open();

      await act(async () => {
        root.render(
          createElement(SurfaceHarness, {
            controller,
            initialSnapshot: controller.getSnapshot(),
            onOpenPreview: vi.fn(),
          }),
        );
      });

      const loadMoreBtn = Array.from(container.querySelectorAll("button")).find(
        (button) => button.textContent?.includes("Load more"),
      );
      expect(loadMoreBtn).not.toBeUndefined();
      await act(async () => {
        loadMoreBtn!.click();
        await Promise.resolve();
      });
      expect(api.paginate).toHaveBeenCalledWith("alice@example.org", rootId);
      expect(container.textContent).toContain("Ops");
    } finally {
      globalThis.IntersectionObserver = originalIntersectionObserver;
    }
  });

  it("renders explicit status badges instead of disabled Unavailable buttons, handles allowed_room_ids eligibility, and opens preview on click, Enter, and Space", async () => {
    const rootId = "!engineering:example.org";
    const joinedRoomIds = new Set([rootId]);
    const inviteOnlyRoom = room(
      "!invite-only:example.org",
      "Invite Only Room",
      RoomType.Default,
      "Unknown",
      { join_rule: "Invite" },
    );
    const privateRoom = room(
      "!private:example.org",
      "Private Room",
      RoomType.Default,
      "Unknown",
      { join_rule: "Private" },
    );
    const ineligibleRestricted = room(
      "!restricted-locked:example.org",
      "Restricted Locked",
      RoomType.Default,
      "Unknown",
      {
        join_rule: "Restricted",
        allowed_room_ids: ["!other-space:example.org"],
      },
    );
    const eligibleKnockRestricted = room(
      "!knock-restricted-ok:example.org",
      "Eligible Knock Restricted",
      RoomType.Default,
      "Unknown",
      {
        join_rule: "KnockRestricted",
        allowed_room_ids: [rootId],
      },
    );
    const requestedRoom = room(
      "!knocked:example.org",
      "Pending Approval",
      RoomType.Default,
      "Knocked",
      { join_rule: "Knock" },
    );
    const bannedRoom = room(
      "!banned:example.org",
      "Banned Room",
      RoomType.Default,
      "Banned",
      { join_rule: "Public" },
    );
    const unknownRuleRoom = room(
      "!unknown:example.org",
      "Unknown Rule",
      RoomType.Default,
      "Unknown",
      { join_rule: "Unknown" },
    );

    const snapshot = branch(rootId, [
      inviteOnlyRoom,
      privateRoom,
      ineligibleRestricted,
      eligibleKnockRestricted,
      requestedRoom,
      bannedRoom,
      unknownRuleRoom,
    ]);
    const api: SpaceBranchApi = {
      open: vi.fn(async () => snapshot),
      snapshot: vi.fn(async () => snapshot),
      paginate: vi.fn(async () => snapshot),
      reset: vi.fn(async () => snapshot),
      close: vi.fn(async () => undefined),
    };
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });
    const onOpenPreview = vi.fn<
      (
        row: VisibleSpaceRoomRow,
        returnFocusElement: HTMLDivElement | null,
      ) => void
    >();
    await controller.open();

    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          controller,
          initialSnapshot: controller.getSnapshot(),
          joinedRoomIds,
          onOpenPreview,
        }),
      );
    });

    const rows = Array.from(
      container.querySelectorAll<HTMLElement>('[role="treeitem"]'),
    );
    expect(rows).toHaveLength(7);
    expect(container.textContent).not.toContain("Unavailable");

    // Non-actionable rows render explicit non-interactive badges (no disabled buttons).
    const readOnlyExpectations: Array<[number, string, SpaceBranchRoom]> = [
      [0, "Invite only", inviteOnlyRoom],
      [1, "Private", privateRoom],
      [2, "Restricted", ineligibleRestricted],
      [4, "Requested", requestedRoom],
      [5, "Banned", bannedRoom],
      [6, "Limited access", unknownRuleRoom],
    ];
    for (const [index, badgeText, expectedRoom] of readOnlyExpectations) {
      const rowEl = rows[index]!;
      expect(rowEl.className).toContain("cursor-pointer");
      expect(rowEl.querySelector("button")).toBeNull();
      expect(rowEl.textContent).toContain(badgeText);

      // Clicking the row opens preview.
      onOpenPreview.mockClear();
      await act(async () => {
        rowEl.click();
      });
      expect(onOpenPreview).toHaveBeenCalledTimes(1);
      expect(onOpenPreview.mock.calls[0]?.[0].room).toEqual(expectedRoom);
      expect(onOpenPreview.mock.calls[0]?.[1]).toBe(rowEl);

      // Clicking directly on the badge also bubbles to open preview.
      const badgeEl = Array.from(rowEl.querySelectorAll("div")).find(
        (el) => el.textContent === badgeText,
      );
      expect(badgeEl).not.toBeUndefined();
      onOpenPreview.mockClear();
      await act(async () => {
        badgeEl!.click();
      });
      expect(onOpenPreview).toHaveBeenCalledTimes(1);
      expect(onOpenPreview.mock.calls[0]?.[0].room).toEqual(expectedRoom);

      // Pressing Enter opens preview.
      onOpenPreview.mockClear();
      await act(async () => {
        rowEl.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
        );
      });
      expect(onOpenPreview).toHaveBeenCalledTimes(1);
      expect(onOpenPreview.mock.calls[0]?.[0].room).toEqual(expectedRoom);

      // Pressing Space opens preview.
      onOpenPreview.mockClear();
      await act(async () => {
        rowEl.dispatchEvent(
          new KeyboardEvent("keydown", { key: " ", bubbles: true }),
        );
      });
      expect(onOpenPreview).toHaveBeenCalledTimes(1);
      expect(onOpenPreview.mock.calls[0]?.[0].room).toEqual(expectedRoom);
    }

    // Eligible KnockRestricted row upgrades to a Join button.
    const eligibleRow = rows[3]!;
    const joinBtn = eligibleRow.querySelector("button");
    expect(joinBtn?.textContent).toBe("Join");
    expect(joinBtn?.disabled).toBe(false);
  });

  it("redirects superseded space rows to joined replacements, hides duplicates, and lets admins update outdated links", async () => {
    const rootId = "!engineering:example.org";
    const snapshot = branch(rootId, [
      room("!old-voice:example.org", "De Stinkhoek", RoomType.VoipRoom, "Left"),
      room("!dup-old:example.org", "General Old", RoomType.Default, "Joined"),
      room("!dup-new:example.org", "General", RoomType.Default, "Joined"),
    ]);
    const api: SpaceBranchApi = {
      open: vi.fn(async () => snapshot),
      snapshot: vi.fn(async () => snapshot),
      paginate: vi.fn(async () => snapshot),
      reset: vi.fn(async () => snapshot),
      close: vi.fn(async () => undefined),
    };
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });
    const upgradeLookup = buildSpaceUpgradeLookup(
      "alice@example.org",
      [
        launchRoom({
          client_id: "alice@example.org",
          room_id: "!new-voice-v12",
          display_name: "De Stinkhoek",
          room_type: RoomType.VoipRoom,
          membership: "Joined",
          upgrade: {
            predecessor_room_id: "!old-voice:example.org",
            successor_room_id: null,
            successor_reason: null,
          },
        }),
        launchRoom({
          client_id: "alice@example.org",
          room_id: "!dup-old:example.org",
          display_name: "General Old",
          membership: "Joined",
          upgrade: {
            predecessor_room_id: null,
            successor_room_id: "!dup-new:example.org",
            successor_reason: null,
          },
        }),
        launchRoom({
          client_id: "alice@example.org",
          room_id: "!dup-new:example.org",
          display_name: "General",
          membership: "Joined",
        }),
      ],
      [],
    );
    const onOpenRoom = vi.fn();
    const onUpdateOutdatedLinks = vi.fn(
      async (_targets: readonly OutdatedSpaceChild[]) => new Map<string, string>(),
    );
    await controller.open();

    // Non-admin view: duplicate hidden, stale-only opens replacement seamlessly with no admin banner.
    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          canEditChildren: false,
          controller,
          initialSnapshot: controller.getSnapshot(),
          onOpenPreview: vi.fn(),
          onOpenRoom,
          upgradeLookup,
        }),
      );
    });

    let rows = Array.from(container.querySelectorAll<HTMLElement>('[role="treeitem"]'));
    expect(rows).toHaveLength(2);
    expect(container.textContent).not.toContain("General Old");
    expect(container.textContent).not.toContain("points to an upgraded room");
    expect(rows[0]!.textContent).toContain("Open");
    expect(rows[0]!.textContent).not.toContain("Replaced");

    await act(async () => {
      rows[0]!.click();
    });
    expect(onOpenRoom).toHaveBeenCalledWith("!new-voice-v12");

    // Admin view: shows Replaced badge on stale-only row + banner covering both outdated links.
    await act(async () => {
      root.render(
        createElement(SurfaceHarness, {
          canEditChildren: true,
          controller,
          initialSnapshot: controller.getSnapshot(),
          onOpenPreview: vi.fn(),
          onOpenRoom,
          onUpdateOutdatedLinks,
          upgradeLookup,
        }),
      );
    });

    rows = Array.from(container.querySelectorAll<HTMLElement>('[role="treeitem"]'));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("Replaced");
    expect(container.textContent).toContain("2 links in this space point to upgraded rooms.");

    const updateBtn = Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent?.includes("Update links"),
    );
    expect(updateBtn).not.toBeUndefined();

    await act(async () => {
      updateBtn!.click();
    });
    expect(onUpdateOutdatedLinks).toHaveBeenCalledTimes(1);
    expect(
      onUpdateOutdatedLinks.mock.calls[0]?.[0].map((target) => target.row.room.room_id),
    ).toEqual(["!old-voice:example.org", "!dup-old:example.org"]);
  });

  it("wraps joined subspaces and rooms in context menus, shows BellOff when muted, and preserves roving focus", async () => {
    const rootId = "!engineering:example.org";
    const platformId = "!platform:example.org";
    const deepSubspaceId = "!infra:example.org";
    const mutedRoomId = "!alerts:example.org";
    const unjoinedRoomId = "!discover:example.org";

    const snapshots: Record<string, SpaceBranchSnapshot> = {
      [rootId]: branch(rootId, [
        room(mutedRoomId, "Alerts"),
        room(platformId, "Platform", RoomType.Space),
        room(unjoinedRoomId, "Discoverable", RoomType.Default, "Unknown"),
      ]),
      [platformId]: branch(platformId, [
        room(deepSubspaceId, "Infra", RoomType.Space),
      ]),
    };
    const api: SpaceBranchApi = {
      open: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      snapshot: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      paginate: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      reset: vi.fn(async (_clientId, branchId) => snapshots[branchId]!),
      close: vi.fn(async () => undefined),
    };
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });
    await controller.open();

    const makeJoinedSpace = (spaceId: string, displayName: string): SpaceSummary => ({
      client_id: "alice@example.org",
      space_id: spaceId,
      display_name: displayName,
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
    });

    const joinedSpacesById = new Map<string, SpaceSummary>([
      [platformId, makeJoinedSpace(platformId, "Platform")],
      [deepSubspaceId, makeJoinedSpace(deepSubspaceId, "Infra")],
    ]);
    const joinedRoomsById = new Map<string, RoomSummary>([
      [
        mutedRoomId,
        launchRoom({
          client_id: "alice@example.org",
          room_id: mutedRoomId,
          display_name: "Alerts",
          push_rule: "DontNotify",
        }),
      ],
    ]);
    useNotificationStore.setState({
      spaceNotifications: {
        [spaceUnreadKey("alice@example.org", deepSubspaceId)]: {
          client_id: "alice@example.org",
          space_id: deepSubspaceId,
          unread_count: 0,
          notification_count: 0,
          highlight_count: 0,
          joined_room_count: 3,
          notification_mode: "Muted",
          all_default: false,
        },
      },
    });

    try {
      await act(async () => {
        root.render(
          createElement(SurfaceHarness, {
            controller,
            initialSnapshot: controller.getSnapshot(),
            joinedRoomIds: new Set([mutedRoomId, platformId, deepSubspaceId]),
            joinedRoomsById,
            joinedSpacesById,
            onOpenPreview: vi.fn(),
          }),
        );
      });

      const alertsRow = [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(
        (el) => el.textContent?.includes("Alerts"),
      )!;
      const platformRow = [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(
        (el) => el.textContent?.includes("Platform"),
      )!;
      const discoverRow = [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(
        (el) => el.textContent?.includes("Discoverable"),
      )!;

      // Muted joined room displays BellOff when parent space is not uniformly muted;
      // non-muted space & unjoined room do not.
      expect(alertsRow.querySelector('[data-slot="space-contents-muted-icon"]')).not.toBeNull();
      expect(platformRow.querySelector('[data-slot="space-contents-muted-icon"]')).toBeNull();
      expect(discoverRow.querySelector('[data-slot="space-contents-muted-icon"]')).toBeNull();

      // When the parent root space itself is uniformly Muted, hide redundant child BellOff icons.
      await act(async () => {
        useNotificationStore.setState((state) => ({
          spaceNotifications: {
            ...state.spaceNotifications,
            [spaceUnreadKey("alice@example.org", rootId)]: {
              client_id: "alice@example.org",
              space_id: rootId,
              unread_count: 0,
              notification_count: 0,
              highlight_count: 0,
              joined_room_count: 2,
              notification_mode: "Muted",
              all_default: false,
            },
          },
        }));
      });
      expect(alertsRow.querySelector('[data-slot="space-contents-muted-icon"]')).toBeNull();

      // Restore root space to Mixed/custom so child muted bell reappears.
      await act(async () => {
        useNotificationStore.setState((state) => ({
          spaceNotifications: {
            ...state.spaceNotifications,
            [spaceUnreadKey("alice@example.org", rootId)]: {
              client_id: "alice@example.org",
              space_id: rootId,
              unread_count: 0,
              notification_count: 0,
              highlight_count: 0,
              joined_room_count: 2,
              notification_mode: "Mixed",
              all_default: false,
            },
          },
        }));
      });
      expect(alertsRow.querySelector('[data-slot="space-contents-muted-icon"]')).not.toBeNull();

      // Keyboard roving focus still works across context-menu-wrapped treeitems.
      await act(async () => {
        alertsRow.focus();
      });
      await act(async () => {
        alertsRow.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        await Promise.resolve();
      });
      expect(document.activeElement).toBe(platformRow);

      // Expand Platform to reveal depth-2 muted subspace "Infra".
      await act(async () => {
        platformRow.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
        await Promise.resolve();
      });
      const infraRow = [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')].find(
        (el) => el.textContent?.includes("Infra"),
      )!;
      expect(infraRow.querySelector('[data-slot="space-contents-muted-icon"]')).not.toBeNull();

      // Right-clicking depth-2 joined subspace opens SpaceContextMenu with Notifications.
      await act(async () => {
        infraRow.dispatchEvent(new MouseEvent("contextmenu", {
          bubbles: true,
          button: 2,
          clientX: 16,
          clientY: 16,
        }));
      });
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Notifications");
        expect(document.body.textContent).toContain("Leave Space");
      });

      // Right-clicking joined room opens RoomContextMenu with Notifications.
      await act(async () => {
        alertsRow.dispatchEvent(new MouseEvent("contextmenu", {
          bubbles: true,
          button: 2,
          clientX: 16,
          clientY: 16,
        }));
      });
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Notifications");
        expect(document.body.textContent).toContain("Leave Room");
      });
    } finally {
      await act(async () => {
        root.unmount();
      });
      root = createRoot(container);
      useNotificationStore.getState().reset();
      document.body.querySelectorAll("[role='menu']").forEach((node) => node.remove());
    }
  });

  it("renders Inbox-style unread and mention pills per joined room and subspace respecting push rules", async () => {
    const rootId = "!unread-root:example.org";
    const normalRoomId = "!normal:example.org";
    const mentionRoomId = "!mention:example.org";
    const markedRoomId = "!marked:example.org";
    const mutedRoomId = "!muted:example.org";
    const subSpaceId = "!sub:example.org";

    const snapshot = branch(rootId, [
      room(normalRoomId, "General"),
      room(mentionRoomId, "Incidents"),
      room(markedRoomId, "Followups"),
      room(mutedRoomId, "Chatter"),
      room(subSpaceId, "Backend", RoomType.Space),
    ]);
    const api: SpaceBranchApi = {
      open: vi.fn(async () => snapshot),
      snapshot: vi.fn(async () => snapshot),
      paginate: vi.fn(async () => snapshot),
      reset: vi.fn(async () => snapshot),
      close: vi.fn(async () => undefined),
    };
    const controller = new SpaceContentsController({
      clientId: "alice@example.org",
      rootSpaceId: rootId,
      api,
    });
    await controller.open();

    const joinedRoomsById = new Map<string, RoomSummary>([
      [normalRoomId, launchRoom({
        client_id: "alice@example.org",
        room_id: normalRoomId,
        display_name: "General",
        push_rule: "Notify",
        unread_count: 4,
        highlight_count: 0,
      })],
      [mentionRoomId, launchRoom({
        client_id: "alice@example.org",
        room_id: mentionRoomId,
        display_name: "Incidents",
        push_rule: "MentionsOnly",
        unread_count: 7,
        highlight_count: 2,
      })],
      [markedRoomId, launchRoom({
        client_id: "alice@example.org",
        room_id: markedRoomId,
        display_name: "Followups",
        push_rule: "MentionsOnly",
        unread_count: 5,
        highlight_count: 0,
        is_marked_unread: true,
      })],
      [mutedRoomId, launchRoom({
        client_id: "alice@example.org",
        room_id: mutedRoomId,
        display_name: "Chatter",
        push_rule: "DontNotify",
        unread_count: 11,
        highlight_count: 3,
      })],
    ]);
    const joinedSpacesById = new Map<string, SpaceSummary>([
      [subSpaceId, {
        client_id: "alice@example.org",
        space_id: subSpaceId,
        display_name: "Backend",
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
      }],
    ]);
    useNotificationStore.setState({
      spaceNotifications: {
        [spaceUnreadKey("alice@example.org", subSpaceId)]: {
          client_id: "alice@example.org",
          space_id: subSpaceId,
          unread_count: 6,
          notification_count: 6,
          highlight_count: 0,
          joined_room_count: 3,
          notification_mode: "AllMessages",
          all_default: true,
        },
      },
    });

    try {
      await act(async () => {
        root.render(
          createElement(SurfaceHarness, {
            controller,
            initialSnapshot: controller.getSnapshot(),
            joinedRoomIds: new Set([normalRoomId, mentionRoomId, markedRoomId, mutedRoomId, subSpaceId]),
            joinedRoomsById,
            joinedSpacesById,
            onOpenPreview: vi.fn(),
          }),
        );
      });

      const findRow = (name: string) =>
        [...container.querySelectorAll<HTMLElement>('[role="treeitem"]')].find((el) =>
          el.textContent?.includes(name),
        )!;

      // Notify room with 4 unread shows Badge pill "4".
      expect(findRow("General").querySelector('[data-slot="space-contents-unread-badge"]')?.textContent).toBe("4");
      // MentionsOnly room with 2 highlights shows NotificationBadge "2".
      expect(findRow("Incidents").querySelector('[data-slot="space-contents-mention-badge"]')?.textContent).toBe("2");
      // MentionsOnly room marked unread with 0 highlights shows primary dot (not passive count 5).
      expect(findRow("Followups").querySelector('[data-slot="space-contents-marked-unread-dot"]')).not.toBeNull();
      expect(findRow("Followups").querySelector('[data-slot="space-contents-unread-badge"]')).toBeNull();
      // Muted room suppresses passive unread/mention badges.
      expect(findRow("Chatter").querySelector('[data-slot="space-contents-unread-badge"]')).toBeNull();
      expect(findRow("Chatter").querySelector('[data-slot="space-contents-mention-badge"]')).toBeNull();
      // Joined subspace shows aggregate unread pill "6".
      expect(findRow("Backend").querySelector('[data-slot="space-contents-unread-badge"]')?.textContent).toBe("6");
    } finally {
      await act(async () => {
        root.unmount();
      });
      root = createRoot(container);
      useNotificationStore.getState().reset();
    }
  });

});
