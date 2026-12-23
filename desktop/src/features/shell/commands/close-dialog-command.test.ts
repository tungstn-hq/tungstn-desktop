// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandContext } from "@/core/commands/types";
import { useShellStore } from "../state/shell-store";
import { closeDialogCommand } from "./close-dialog-command";

function makeContext(target: EventTarget | null): CommandContext {
  return {
    source: "keyboard",
    activeRoomId: "!room:example.org",
    target,
  };
}

describe("closeDialogCommand", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    useShellStore.setState({
      settingsOverlayStack: [{ kind: "room", clientId: "client-1", roomId: "!room:example.org" }],
      settingsOverlayClosing: false,
      shortcutOverviewOpen: false,
      commandPaletteOpen: false,
    });
  });

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("allows closing SettingsOverlayFrame when no floating dialog or menu is open", () => {
    const overlay = document.createElement("section");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("data-settings-overlay", "");
    const button = document.createElement("button");
    overlay.appendChild(button);
    document.body.appendChild(overlay);

    expect(closeDialogCommand.canRun?.(makeContext(button))).toBe(true);
  });

  it("defers Escape when an unmanaged floating dialog such as UserInfoPopover is open", () => {
    const overlay = document.createElement("section");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("data-settings-overlay", "");
    const trigger = document.createElement("button");
    overlay.appendChild(trigger);
    document.body.appendChild(overlay);

    const popover = document.createElement("div");
    popover.setAttribute("role", "dialog");
    popover.setAttribute("aria-label", "User profile: Blair");
    document.body.appendChild(popover);

    // Focus remains on trigger inside SettingsOverlayFrame, yet Escape must dismiss the popover first.
    expect(closeDialogCommand.canRun?.(makeContext(trigger))).toBe(false);
  });

  it("defers Escape when a Radix menu or listbox is open over SettingsOverlayFrame", () => {
    const overlay = document.createElement("section");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("data-settings-overlay", "");
    const trigger = document.createElement("button");
    overlay.appendChild(trigger);
    document.body.appendChild(overlay);

    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    const menuItem = document.createElement("div");
    menu.appendChild(menuItem);
    document.body.appendChild(menu);

    expect(closeDialogCommand.canRun?.(makeContext(menuItem))).toBe(false);
    expect(closeDialogCommand.canRun?.(makeContext(trigger))).toBe(false);

    menu.remove();

    const listbox = document.createElement("div");
    listbox.setAttribute("role", "listbox");
    document.body.appendChild(listbox);

    expect(closeDialogCommand.canRun?.(makeContext(trigger))).toBe(false);
  });
});
