// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAppCommands } from "@/app/register-app-commands";
import { commandIds } from "@/core/commands/ids";
import { commitPreference } from "@/core/preferences/preference-commits";
import { preferenceKeys } from "@/core/preferences/preference-keys";
import { installFocusedBrowserShortcutRecorder } from "@/core/shortcuts/shortcut-recorder";
import { ShortcutListener } from "@/core/shortcuts/shortcut-listener";
import { useRoomStore } from "@/stores/room-store";
import { useClientStore } from "@/stores/client-store";
import { useShellStore } from "../state/shell-store";
import { getCommandPaletteItems } from "./command-palette";
import { ShortcutOverview } from "./shortcut-overview";

const prefs = vi.hoisted(() => new Map<string, string | boolean>());
vi.mock("@/core/bridge/preferences", () => ({
  getPreference: async (key: string) => prefs.get(key) ?? null,
  setPreference: async (key: string, value: string) => { prefs.set(key, value); },
}));
registerAppCommands();

describe("keyboard shortcut overview", () => {
  let host: HTMLElement;
  let root: Root;
  beforeEach(() => {
    prefs.clear();
    useClientStore.setState({ activeClientId: "account" });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    useClientStore.setState({ activeClientId: null });
    delete document.body.dataset.shortcutRecording;
    useShellStore.setState({ shortcutOverviewOpen: false, commandPaletteOpen: false, overviewReturnFocus: null, paletteReturnFocus: null });
    vi.restoreAllMocks();
  });

  async function render() {
    await act(async () => root.render(<><ShortcutListener/><textarea defaultValue="unfinished draft"/><ShortcutOverview/></>));
    const draft = host.querySelector("textarea")!;
    draft.focus();
    draft.setSelectionRange(3, 7);
    return draft;
  }
  async function press(init: KeyboardEventInit) {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    await act(async () => document.activeElement!.dispatchEvent(event));
    return event.defaultPrevented;
  }
  const dialog = () => document.querySelector<HTMLElement>("[data-shortcut-overview]");
  const slash = { key: "/", code: "Slash", ctrlKey: true };

  it.each(["MacIntel", "Win32", "Linux x86_64"])("uses literal Ctrl+/ from a draft on %s and restores its selection", async platform => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    const draft = await render();
    expect(await press({ ...slash, repeat: true })).toBe(false);
    expect(await press({ ...slash, key: "?", shiftKey: true })).toBe(false);
    expect(await press({ ...slash, ctrlKey: false, metaKey: true })).toBe(false);
    expect(await press({ ...slash, isComposing: true })).toBe(false);
    expect(dialog()).toBeNull();

    document.body.dataset.shortcutRecording = "true";
    const recorded = vi.fn();
    const stop = installFocusedBrowserShortcutRecorder(recorded);
    await press(slash);
    stop();
    delete document.body.dataset.shortcutRecording;
    const expected = platform === "MacIntel" ? "Control+/" : "Mod+/";
    expect(recorded).toHaveBeenCalledWith(expected);
    expect(dialog()).toBeNull();

    expect(await press(slash)).toBe(true);
    expect(dialog()?.textContent).toContain("Edit your last message");
    const overviewRow = Array.from(dialog()!.querySelectorAll("dt")).find(item => item.textContent === "Show keyboard shortcuts")!;
    expect(overviewRow.nextElementSibling?.textContent).toBe("Ctrl/");
    await act(async () => dialog()!.querySelector<HTMLElement>("[role='region']")!.focus());
    expect(await press({ code: "Escape", key: "Escape" })).toBe(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(draft));
    expect([draft.value, draft.selectionStart, draft.selectionEnd]).toEqual(["unfinished draft", 3, 7]);
  });

  it("shows the fixed chords that still receive key events after rebinding a room action", async () => {
    prefs.set(preferenceKeys.keyboardShortcuts, JSON.stringify({ [commandIds.composerFocus]: "Enter" }));
    useRoomStore.setState({ activeRoomId: "!room:example.org" });
    try {
      const draft = await render();
      draft.dataset.commandTarget = "composer-input";
      const downstream = vi.fn();
      draft.addEventListener("keydown", downstream);
      expect(await press({ key: "Enter", code: "Enter" })).toBe(true);
      expect(downstream).not.toHaveBeenCalled();

      const palette = document.createElement("div");
      palette.dataset.shortcutScope = "modal";
      palette.setAttribute("role", "dialog");
      const search = document.createElement("input");
      palette.append(search);
      host.append(palette);
      search.focus();
      expect(await press({ key: "Enter", code: "Enter" })).toBe(false);
      expect(document.activeElement).toBe(search);
      palette.remove();

      draft.focus();
      await press(slash);
      expect(dialog()?.textContent).not.toContain("Send message");
      const accept = Array.from(dialog()!.querySelectorAll("dt")).find(item => item.textContent === "Choose the selected suggestion");
      expect(accept?.nextElementSibling?.textContent).toBe("Tab");
    } finally {
      useRoomStore.setState({ activeRoomId: null });
    }
  });

  it("respects another modal, an existing conflict, a live rebind and a cleared binding", async () => {
    prefs.set(preferenceKeys.keyboardShortcuts, JSON.stringify({ [commandIds.commandPaletteToggle]: "Mod+/" }));
    const draft = await render();
    await press(slash);
    expect(useShellStore.getState().commandPaletteOpen).toBe(true);
    expect(dialog()).toBeNull();
    useShellStore.getState().closeCommandPalette();

    const setBindings = (value: Record<string, string | null>) => act(async () => {
      await commitPreference({ key: preferenceKeys.keyboardShortcuts, value: JSON.stringify(value) });
    });
    await setBindings({ [commandIds.showKeyboardShortcuts]: "F7", [commandIds.dialogClose]: "F8" });
    const modal = document.createElement("div");
    modal.setAttribute("role", "alertdialog");
    host.append(modal);
    expect(await press({ key: "F7", code: "F7" })).toBe(false);
    modal.remove();
    expect(await press({ key: "F7", code: "F7" })).toBe(true);
    await act(async () => dialog()!.querySelector<HTMLElement>("[role='region']")!.focus());
    await setBindings({ [commandIds.showKeyboardShortcuts]: null, [commandIds.dialogClose]: "F8" });
    expect(dialog()!.textContent).not.toContain("Show keyboard shortcuts");
    await press({ key: "Escape", code: "Escape" });
    expect(useShellStore.getState().shortcutOverviewOpen).toBe(true);
    expect(await press({ key: "F8", code: "F8" })).toBe(true);
    await vi.waitFor(() => expect(document.activeElement).toBe(draft));
    expect(await press(slash)).toBe(false);
    expect(getCommandPaletteItems(null).map(command => command.id)).toContain(commandIds.showKeyboardShortcuts);
  });
});
