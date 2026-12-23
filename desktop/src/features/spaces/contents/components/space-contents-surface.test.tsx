// @vitest-environment happy-dom

import {
  createElement,
  useEffect,
  useState,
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
  SpaceBranchRoom,
  SpaceBranchSnapshot,
} from "@/core/types";
import { RoomType } from "@/core/types";
import {
  SpaceContentsController,
  type SpaceBranchApi,
  type SpaceContentsControllerSnapshot,
} from "../controller/space-contents-controller";
import type { VisibleSpaceRoomRow } from "../model/visible-space-rows";
import { SpaceContentsSurface } from "./space-contents-surface";

function room(
  roomId: string,
  name: string,
  roomType: SpaceBranchRoom["room_type"] = RoomType.Default,
  membership: SpaceBranchRoom["membership"] = "Joined",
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
  };
}

function branch(
  branchId: string,
  rooms: SpaceBranchRoom[],
): SpaceBranchSnapshot {
  return {
    client_id: "alice@example.org",
    branch_id: branchId,
    space_id: branchId,
    revision: 0,
    space: room(branchId, "Engineering", RoomType.Space),
    rooms,
    pagination: { Idle: { end_reached: true } },
  };
}

function SurfaceHarness({
  controller,
  initialSnapshot,
  onOpenPreview,
  onOpenRoom = vi.fn(),
  onOpenSpace = vi.fn(),
}: {
  controller: SpaceContentsController;
  initialSnapshot: SpaceContentsControllerSnapshot;
  onOpenPreview: (
    row: VisibleSpaceRoomRow,
    returnFocusElement: HTMLDivElement | null,
  ) => void;
  onOpenRoom?: (roomId: string) => void;
  onOpenSpace?: (row: VisibleSpaceRoomRow) => void;
}) {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  useEffect(() => controller.subscribe(setSnapshot), [controller]);
  return (
    <SpaceContentsSurface
      clientId="alice@example.org"
      controller={controller}
      navigationPath={[
        {
          clientId: "alice@example.org",
          spaceId: "!engineering:example.org",
          displayName: "Engineering",
        },
      ]}
      snapshot={snapshot}
      onAdd={vi.fn()}
      onNavigateBreadcrumb={vi.fn()}
      onOpenPreview={onOpenPreview}
      onOpenRoom={onOpenRoom}
      onOpenSpace={onOpenSpace}
    />
  );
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
    general.focus();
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

});
