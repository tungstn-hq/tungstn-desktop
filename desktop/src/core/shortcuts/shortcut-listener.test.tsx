// @vitest-environment happy-dom

import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAppCommands } from "@/app/register-app-commands";
import { commandIds } from "@/core/commands/ids";
import { preferenceKeys } from "@/core/preferences/preference-keys";
import { useShellStore } from "@/features/shell";
import { useRoomStore } from "@/stores/room-store";
import { MessageSearch } from "@/features/timeline/components/chat/message-search";
import { SettingsOverlayFrame } from "@/shared/settings-shell";
import { ShortcutListener } from "./shortcut-listener";

const preferenceMocks = vi.hoisted(() => ({
  getPreference: vi.fn(),
}));

vi.mock("@/core/bridge/preferences", () => ({
  getPreference: (key: string) => preferenceMocks.getPreference(key),
}));

registerAppCommands();

describe("ShortcutListener settings overlay close binding", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    useShellStore.setState({
      commandPaletteOpen: false,
      settingsOverlayStack: [],
      settingsOverlayClosing: false,
    });
    preferenceMocks.getPreference.mockReset();
    preferenceMocks.getPreference.mockImplementation(async (key: string) => {
      if (key === preferenceKeys.keyboardShortcuts) {
        return JSON.stringify({ [commandIds.dialogClose]: "F8" });
      }
      if (key === preferenceKeys.voipPushToTalkEnabled) return false;
      return null;
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    vi.runAllTimers();
    vi.useRealTimers();
    container.remove();
    useShellStore.setState({
      commandPaletteOpen: false,
      settingsOverlayStack: [],
      settingsOverlayClosing: false,
    });
  });

  it("uses the configured close-dialog binding instead of hard-coded Escape", async () => {
    useShellStore.getState().openRoomSettings("client-1", "!alice:example.com");
    await renderListenerWithOverlay();
    const target = container.querySelector<HTMLElement>("[data-shortcut-target]");

    const escapeEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      code: "Escape",
      key: "Escape",
    });
    await act(async () => {
      target?.dispatchEvent(escapeEvent);
    });

    expect(escapeEvent.defaultPrevented).toBe(false);
    expect(useShellStore.getState().settingsOverlayClosing).toBe(false);

    const configuredEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      code: "F8",
      key: "F8",
    });
    await act(async () => {
      target?.dispatchEvent(configuredEvent);
    });

    expect(configuredEvent.defaultPrevented).toBe(true);
    expect(useShellStore.getState().settingsOverlayClosing).toBe(true);
  });

  it.each(["Linux x86_64", "MacIntel"])("toggles the palette and focuses only an available room search on %s", async platform => {
    const platformSpy = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    const onChange = vi.fn();
    useRoomStore.setState({ activeRoomId: "!conversation:example.org" });
    try {
      await act(async () => root.render(<><ShortcutListener /><div data-room-main="">
        <textarea defaultValue="unsent draft" />
        <MessageSearch active query="existing search" onQueryChange={onChange} onSubmit={vi.fn()} onClose={vi.fn()} />
      </div></>));
      const press = (key: string) => {
        const event = new KeyboardEvent("keydown", { key, code: `Key${key.toUpperCase()}`, bubbles: true, cancelable: true,
          ctrlKey: platform !== "MacIntel", metaKey: platform === "MacIntel" });
        document.activeElement!.dispatchEvent(event);
        return event.defaultPrevented;
      };
      const draft = container.querySelector("textarea")!;
      const search = container.querySelector<HTMLInputElement>('[role="searchbox"]')!;
      draft.focus();
      expect(press("k")).toBe(true);
      expect(useShellStore.getState().commandPaletteOpen).toBe(true);
      const modal = document.createElement("div");
      modal.setAttribute("role", "dialog");
      const modalInput = document.createElement("input");
      modal.append(modalInput);
      container.append(modal);
      modalInput.focus();
      expect(press("f")).toBe(false);
      expect(document.activeElement).toBe(modalInput);
      expect(press("k")).toBe(true);
      expect(useShellStore.getState().commandPaletteOpen).toBe(false);
      modal.remove();
      draft.focus();
      expect(press("f")).toBe(true);
      expect(document.activeElement).toBe(search);
      expect(search.value).toBe("existing search");
      expect(draft.value).toBe("unsent draft");
      expect(onChange).not.toHaveBeenCalled();
      const room = draft.parentElement!;
      room.setAttribute("inert", "");
      expect(press("f")).toBe(false);
      room.removeAttribute("inert");
      room.removeAttribute("data-room-main");
      expect(press("f")).toBe(false);
    } finally {
      platformSpy.mockRestore();
      useRoomStore.setState({ activeRoomId: null });
    }
  });

  it.each(["dialog", "alertdialog"] as const)(
    "leaves close handling to a nested %s instead of closing settings underneath it",
    async (nestedDialogRole) => {
    useShellStore.getState().openRoomSettings("client-1", "!bob:example.com");
    await renderListenerWithOverlay(nestedDialogRole);
    const target = container.querySelector<HTMLElement>("[data-shortcut-target]");
    const configuredEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      code: "F8",
      key: "F8",
    });

    await act(async () => {
      target?.dispatchEvent(configuredEvent);
    });

    expect(configuredEvent.defaultPrevented).toBe(false);
    expect(useShellStore.getState().settingsOverlayClosing).toBe(false);
    },
  );

  async function renderListenerWithOverlay(
    nestedDialogRole?: "dialog" | "alertdialog",
  ): Promise<void> {
    const content = nestedDialogRole
      ? createElement(
          "div",
          { role: nestedDialogRole },
          createElement(
            "button",
            { "data-shortcut-target": true },
            "Nested dialog action",
          ),
        )
      : createElement("input", {
          "aria-label": "Settings field",
          "data-shortcut-target": true,
        });

    await act(async () => {
      root.render(
        createElement(
          Fragment,
          null,
          createElement(ShortcutListener),
          createElement(
            SettingsOverlayFrame,
            {
              children: content,
              closing: false,
              label: "Room Settings",
            },
          ),
        ),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
  }
});
