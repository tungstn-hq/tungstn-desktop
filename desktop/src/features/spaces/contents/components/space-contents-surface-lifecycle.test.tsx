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
import { SpaceContentsSurface } from "./space-contents-surface";

function room(
  roomId: string,
  name: string,
  roomType: SpaceBranchRoom["room_type"] = RoomType.Default,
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
    membership: "Joined",
    via: [],
    suggested: false,
  };
}

function branch(
  branchId: string,
  rooms: SpaceBranchRoom[],
  revision = 0,
): SpaceBranchSnapshot {
  return {
    client_id: "alice@example.org",
    branch_id: branchId,
    space_id: branchId,
    revision,
    space: room(branchId, "Engineering", RoomType.Space),
    rooms,
    pagination: { Idle: { end_reached: true } },
  };
}

function Harness({
  controller,
  initialSnapshot,
}: {
  controller: SpaceContentsController;
  initialSnapshot: SpaceContentsControllerSnapshot;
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
      onAdd={null}
      onNavigateBreadcrumb={vi.fn()}
      onOpenPreview={vi.fn()}
      onOpenRoom={vi.fn()}
      onOpenSpace={vi.fn()}
    />
  );
}

describe("SpaceContentsSurface lifecycle", () => {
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

  it("preserves the focused path instance across SDK branch updates", async () => {
    const rootId = "!engineering:example.org";
    const platformId = "!platform:example.org";
    let latest = branch(rootId, [
      room("!general:example.org", "General"),
      room(platformId, "Platform", RoomType.Space),
    ]);
    const api: SpaceBranchApi = {
      open: vi.fn(async () => latest),
      snapshot: vi.fn(async () => latest),
      paginate: vi.fn(async () => latest),
      reset: vi.fn(async () => latest),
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
        createElement(Harness, {
          controller,
          initialSnapshot: controller.getSnapshot(),
        }),
      );
    });

    const platform = [...container.querySelectorAll<HTMLElement>(
      '[role="treeitem"]',
    )].find((element) => element.textContent?.includes("Platform"))!;
    await act(async () => platform.focus());

    latest = branch(
      rootId,
      [
        room("!general:example.org", "General"),
        room(platformId, "Platform updated", RoomType.Space),
      ],
      1,
    );
    await act(async () => {
      await controller.handleBranchUpdated({
        client_id: "alice@example.org",
        branch_id: rootId,
        revision: 1,
      });
    });

    const updatedPlatform = [...container.querySelectorAll<HTMLElement>(
      '[role="treeitem"]',
    )].find((element) => element.textContent?.includes("Platform updated"))!;
    expect(document.activeElement).toBe(updatedPlatform);
    expect(updatedPlatform.tabIndex).toBe(0);
  });

  it("keeps a thousand loaded rows stable in the page-owned tree", async () => {
    const rootId = "!engineering:example.org";
    const latest = branch(
      rootId,
      Array.from({ length: 1_000 }, (_, index) =>
        room(`!room-${index}:example.org`, `Room ${index}`),
      ),
    );
    const api: SpaceBranchApi = {
      open: vi.fn(async () => latest),
      snapshot: vi.fn(async () => latest),
      paginate: vi.fn(async () => latest),
      reset: vi.fn(async () => latest),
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
        createElement(Harness, {
          controller,
          initialSnapshot: controller.getSnapshot(),
        }),
      );
    });

    expect(controller.getSnapshot().items).toHaveLength(1_000);
    expect(container.querySelectorAll('[role="treeitem"]')).toHaveLength(1_000);
    const tree = container.querySelector<HTMLElement>('[role="tree"]');
    expect(tree?.style.height).toBe("");
    expect(tree?.className).not.toContain("scrollbar");
    expect(
      container.querySelector<HTMLElement>('[role="treeitem"]')?.className,
    ).toContain("[content-visibility:auto]");
  });
});
