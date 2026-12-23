// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { launchRoom } from "@/test/launch-fixtures";
import { useRoomStore } from "@/stores/room-store";
import { useClientStore } from "@/stores/client-store";
import { useNavigationStore } from "@/features/navigation";
import { CommandPaletteContent } from "./command-palette-content";

it("finds joined and invited conversations across Spaces, distinguishes equal names, and opens by keyboard", async () => {
  useClientStore.setState({ activeClientId: "a", clientIds: ["a"] });
  useRoomStore.setState({ rooms: [
    launchRoom({ room_id: "!one", display_name: "Project" }),
    launchRoom({ room_id: "!two", display_name: "Project", membership: "Invited" }),
    launchRoom({ client_id: "b", room_id: "!private", display_name: "Private Project" }),
    launchRoom({ room_id: "!left", display_name: "Former Project", membership: "Left" }),
  ] });
  const node = document.createElement("div"); document.body.append(node); const root = createRoot(node);
  try {
    await act(async () => root.render(<CommandPaletteContent activeClientId="a" commands={[]} registeredSettings={[]} sectionsById={new Map()} onOpenSetting={vi.fn()} onRunCommand={vi.fn()} />));
    const input = node.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Project");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(node.textContent).toContain("!one");
    expect(node.querySelector('[data-command-palette-item]')?.getAttribute("aria-setsize")).toBe("2");
    expect(node.textContent).not.toContain("Private Project"); expect(node.textContent).not.toContain("Former Project");
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowDown" })));
    expect(node.textContent).toContain("!two");
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Enter" })));
    expect(useNavigationStore.getState().pending?.destination).toMatchObject({ kind: "room", roomId: "!two" });
  } finally { await act(async () => root.unmount()); node.remove(); }
});
