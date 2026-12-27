// @vitest-environment happy-dom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRoomStore } from "@/stores/room-store";
import { useSpaceStore } from "@/stores/space-store";
import { launchRoom, launchSpace } from "@/test/launch-fixtures";
import { AddSpaceChildrenDialog } from "./add-space-children-dialog";

describe("AddSpaceChildrenDialog layout", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useRoomStore.setState({
      rooms: [
        launchRoom({
          client_id: "client-1",
          room_id: "!candidate:example.org",
          display_name: "General",
        }),
      ],
    });
    useSpaceStore.setState({
      spaces: [
        launchSpace({
          client_id: "client-1",
          space_id: "!parent:example.org",
          display_name: "Engineering",
        }),
      ],
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    useRoomStore.setState({ rooms: [] });
    useSpaceStore.setState({ spaces: [] });
  });

  it("uses flexible vertical scrolling and viewport margins so the footer cannot clip at 600px", async () => {
    const parentSpace = launchSpace({
      client_id: "client-1",
      space_id: "!parent:example.org",
      display_name: "Engineering",
    });

    await act(async () => {
      root.render(
        <AddSpaceChildrenDialog
          open
          parentSpace={parentSpace}
          directChildIds={[]}
          onChildrenChanged={vi.fn().mockResolvedValue(undefined)}
          onCreateOrJoin={vi.fn()}
          onOpenChange={vi.fn()}
        />,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']");
    expect(dialog?.className).toContain("w-[calc(100vw-2rem)]");
    expect(dialog?.className).toContain("max-h-[min(46rem,calc(100dvh-2rem))]");
    expect(dialog?.className).toContain("flex-col");
    expect(dialog?.className).toContain("overflow-hidden");

    const title = dialog?.querySelector<HTMLElement>("h2");
    const header = title?.parentElement;
    expect(header?.className).toContain("shrink-0");
    expect(header?.className).toContain("pr-12");

    const body = header?.nextElementSibling as HTMLElement | null;
    expect(body?.className).toContain("flex");
    expect(body?.className).toContain("min-h-0");
    expect(body?.className).toContain("flex-1");
    expect(body?.className).toContain("flex-col");

    const scrollArea = body?.querySelector<HTMLElement>(".overflow-y-auto");
    expect(scrollArea?.className).toContain("min-h-0");
    expect(scrollArea?.className).toContain("flex-1");
    expect(scrollArea?.classList.contains("h-[24rem]")).toBe(false);

    const createOrJoinBtn = Array.from(dialog?.querySelectorAll("button") ?? []).find((btn) =>
      btn.textContent?.includes("Create or join by address"),
    );
    const footer = createOrJoinBtn?.parentElement;
    expect(footer?.className).toContain("shrink-0");
    expect(footer?.className).toContain("sm:flex-wrap");
    expect(createOrJoinBtn?.className).toContain("sm:mr-auto");
    expect(createOrJoinBtn?.classList.contains("mr-auto")).toBe(false);
    expect(createOrJoinBtn?.className).toContain("whitespace-normal");
  });

  it("clears the search query on Escape inside SearchField without dismissing the dialog", async () => {
    const parentSpace = launchSpace({
      client_id: "client-1",
      space_id: "!parent:example.org",
      display_name: "Engineering",
    });
    const onOpenChange = vi.fn();

    await act(async () => {
      root.render(
        <AddSpaceChildrenDialog
          open
          parentSpace={parentSpace}
          directChildIds={[]}
          onChildrenChanged={vi.fn().mockResolvedValue(undefined)}
          onCreateOrJoin={vi.fn()}
          onOpenChange={onOpenChange}
        />,
      );
    });

    const searchInput = document.body.querySelector<HTMLInputElement>('input[role="searchbox"]');
    expect(searchInput).not.toBeNull();

    const valueSetter = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set;
    await act(async () => {
      searchInput!.focus();
      valueSetter?.call(searchInput, "General");
      searchInput!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(searchInput!.value).toBe("General");

    await act(async () => {
      searchInput!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(searchInput!.value).toBe("");
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("excludes superseded rooms and spaces from add-to-space candidates", async () => {
    const parentSpace = launchSpace({
      client_id: "client-1",
      space_id: "!parent:example.org",
      display_name: "Engineering",
    });

    useRoomStore.setState({
      rooms: [
        launchRoom({
          client_id: "client-1",
          room_id: "!old-voice:example.org",
          display_name: "De Stinkhoek (Old)",
          upgrade: {
            predecessor_room_id: null,
            successor_room_id: "!new-voice-v12",
            successor_reason: "Upgraded to v12",
          },
        }),
        launchRoom({
          client_id: "client-1",
          room_id: "!new-voice-v12",
          display_name: "De Stinkhoek",
          upgrade: {
            predecessor_room_id: "!old-voice:example.org",
            successor_room_id: null,
            successor_reason: null,
          },
        }),
      ],
    });
    useSpaceStore.setState({
      spaces: [
        parentSpace,
        launchSpace({
          client_id: "client-1",
          space_id: "!old-subspace:example.org",
          display_name: "Legacy Subspace",
          upgrade: {
            predecessor_room_id: null,
            successor_room_id: "!new-subspace:example.org",
            successor_reason: null,
          },
        }),
        launchSpace({
          client_id: "client-1",
          space_id: "!new-subspace:example.org",
          display_name: "Active Subspace",
        }),
      ],
    });

    await act(async () => {
      root.render(
        <AddSpaceChildrenDialog
          open
          parentSpace={parentSpace}
          directChildIds={[]}
          onChildrenChanged={vi.fn().mockResolvedValue(undefined)}
          onOpenChange={vi.fn()}
        />,
      );
    });

    const dialog = document.body.querySelector<HTMLElement>("[role='dialog']");
    expect(dialog?.textContent).toContain("De Stinkhoek");
    expect(dialog?.textContent).not.toContain("De Stinkhoek (Old)");
    expect(dialog?.textContent).toContain("Active Subspace");
    expect(dialog?.textContent).not.toContain("Legacy Subspace");
  });
});
