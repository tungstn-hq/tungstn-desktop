import { describe, expect, it, vi } from "vitest";
import { resolveFocusedShortcuts } from "@/core/shortcuts/keymap";
import { commandIds } from "@/core/commands/ids";
import {
  createDraftKeyboardShortcutRow,
  keyboardShortcutsWithBinding,
  keyboardShortcutsWithReassignedBinding,
  keyboardShortcutsWithResetBinding,
  keyboardShortcutsWithoutCommand,
  removeDraftKeyboardShortcutRow,
  updateDraftKeyboardShortcutRows,
  type DraftKeyboardShortcutRow,
} from "./keyboard-shortcut-settings";

describe("draft keyboard shortcut rows", () => {
  it("creates, updates, and removes draft rows", () => {
    const draft = createDraftKeyboardShortcutRow("draft-1");
    expect(draft).toEqual({
      id: "draft-1",
      commandId: null,
      keys: null,
    });

    const updated = updateDraftKeyboardShortcutRows([draft], "draft-1", {
      commandId: commandIds.commandPaletteToggle,
      keys: "Mod+P",
    });
    expect(updated).toEqual([
      {
        id: "draft-1",
        commandId: commandIds.commandPaletteToggle,
        keys: "Mod+P",
      },
    ]);
    expect(removeDraftKeyboardShortcutRow(updated, "draft-1")).toEqual([]);
  });
});

describe("keyboard shortcut map edits", () => {
  it("stores custom bindings and removes redundant default bindings", () => {
    expect(
      keyboardShortcutsWithBinding(
        {},
        commandIds.commandPaletteToggle,
        "Mod+P",
      ),
    ).toEqual({
      [commandIds.commandPaletteToggle]: "Mod+P",
    });

    expect(
      keyboardShortcutsWithBinding(
        { [commandIds.commandPaletteToggle]: "Mod+P" },
        commandIds.commandPaletteToggle,
        "Mod+K",
      ),
    ).toEqual({});
  });

  it("unassigns default shortcuts with null and custom-only shortcuts by deletion", () => {
    expect(keyboardShortcutsWithoutCommand({}, commandIds.settingsOpen)).toEqual(
      {
        [commandIds.settingsOpen]: null,
      },
    );

    expect(
      keyboardShortcutsWithoutCommand(
        { [commandIds.voiceToggleMute]: "Mod+M" },
        commandIds.voiceToggleMute,
      ),
    ).toEqual({});
  });

  it("reassigns a binding from one command to another", () => {
    expect(
      keyboardShortcutsWithReassignedBinding(
        { [commandIds.settingsOpen]: "Mod+," },
        commandIds.settingsOpen,
        commandIds.commandPaletteToggle,
        "Mod+P",
      ),
    ).toEqual({
      [commandIds.settingsOpen]: null,
      [commandIds.commandPaletteToggle]: "Mod+P",
    });
  });

  it("resets an override back to the default binding", () => {
    expect(
      keyboardShortcutsWithResetBinding(
        {
          [commandIds.commandPaletteToggle]: "Mod+P",
          [commandIds.settingsOpen]: "Mod+;",
        },
        commandIds.commandPaletteToggle,
      ),
    ).toEqual({
      [commandIds.settingsOpen]: "Mod+;",
    });
  });

  it("leaves unrelated draft rows untouched", () => {
    const rows: DraftKeyboardShortcutRow[] = [
      {
        id: "draft-1",
        commandId: commandIds.commandPaletteToggle,
        keys: "Mod+P",
      },
    ];

    expect(
      updateDraftKeyboardShortcutRows(rows, "draft-2", {
        keys: "Mod+K",
      }),
    ).toEqual(rows);
  });
});


it.each([["MacIntel", "Control+/"], ["Win32", "Mod+/"], ["Linux x86_64", "Mod+/"]])(
  "records and resets the overview to literal Control on %s", (platform, expected) => {
    vi.stubGlobal("navigator", { platform });
    try {
      expect(keyboardShortcutsWithBinding({}, commandIds.showKeyboardShortcuts, expected)).toEqual({});
      const reset = keyboardShortcutsWithResetBinding({ [commandIds.showKeyboardShortcuts]: "F4" }, commandIds.showKeyboardShortcuts);
      expect(resolveFocusedShortcuts(reset, []).find(binding => binding.command === commandIds.showKeyboardShortcuts)?.keys).toBe(expected);
    } finally {
      vi.unstubAllGlobals();
    }
  },
);
