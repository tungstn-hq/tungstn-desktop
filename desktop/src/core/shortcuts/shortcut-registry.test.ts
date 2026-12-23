import { describe, expect, it } from "vitest";
import {
  registeredCommands,
  registerAppCommands,
} from "@/app/register-app-commands";
import { commandIds, type CommandId } from "@/core/commands/ids";
import { commandRegistry } from "@/core/commands/registry";
import {
  applyCustomShortcuts,
  getDefaultShortcuts,
  orderShortcutBindings,
  parseCustomShortcutMap,
  serializeCustomShortcutMap,
} from "./keymap";
import { commandIdsForShortcuts, getActiveShortcutScopes, shortcutBindingKey } from "./shortcut-manager";

registerAppCommands();

describe("shortcut registry", () => {
  it("does not define duplicate command ids", () => {
    const ids = registeredCommands.map((command) => command.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("only references registered commands", () => {
    for (const commandId of commandIdsForShortcuts(getDefaultShortcuts())) {
      expect(commandRegistry.has(commandId)).toBe(true);
    }
  });

  it("keeps the palette toggle available from its editable search field", () => {
    expect(commandRegistry.get(commandIds.commandPaletteToggle)?.allowInEditable).toBe(true);
  });

  it("defaults to distinct palette and room search bindings and keeps saved overrides", () => {
    expect(getDefaultShortcuts()).toContainEqual({ command: commandIds.commandPaletteToggle, keys: "Mod+K", scope: "global" });
    expect(getDefaultShortcuts()).toContainEqual({ command: commandIds.roomSearchMessages, keys: "Mod+F", scope: "room" });
    expect(getDefaultShortcuts().some(binding => binding.command === commandIds.composerFocus)).toBe(false);
    const custom = applyCustomShortcuts(getDefaultShortcuts(), {
      [commandIds.composerFocus]: "Mod+K", [commandIds.commandPaletteToggle]: "Mod+Shift+P", [commandIds.roomSearchMessages]: null,
    });
    expect(custom).toContainEqual({ command: commandIds.composerFocus, keys: "Mod+K", scope: "room" });
    expect(custom).toContainEqual({ command: commandIds.commandPaletteToggle, keys: "Mod+Shift+P", scope: "global" });
    expect(custom.some(binding => binding.command === commandIds.roomSearchMessages)).toBe(false);
  });

  it("keeps the close-dialog binding available from editable dialog fields", () => {
    expect(commandRegistry.get(commandIds.dialogClose)?.allowInEditable).toBe(true);
  });

  it("does not define duplicate key chords in the same scope", () => {
    const seen = new Set<string>();

    for (const binding of getDefaultShortcuts()) {
      const key = shortcutBindingKey(binding);
      expect(seen.has(key)).toBe(false);
      seen.add(key);
    }
  });

  it("derives shortcut scopes from active app context", () => {
    expect(getActiveShortcutScopes({
      activeRoomId: "!room:example.com",
      hasActiveVoiceSession: true,
      hasOpenModal: true,
      target: null,
    })).toEqual(["modal", "voice", "room", "global"]);
  });

  it("omits defaults that are intentionally unassigned", () => {
    const bindings = applyCustomShortcuts(getDefaultShortcuts(), {
      [commandIds.settingsOpen]: null,
    });

    expect(
      bindings.some((binding) => binding.command === commandIds.settingsOpen),
    ).toBe(false);
  });

  it("keeps custom-added shortcut commands", () => {
    const bindings = applyCustomShortcuts(getDefaultShortcuts(), {
      [commandIds.voiceToggleMute]: "Alt+M",
    });

    expect(bindings).toContainEqual({
      command: commandIds.voiceToggleMute,
      keys: "Alt+M",
      scope: "global",
    });
  });

  it("round-trips unassigned shortcut overrides", () => {
    expect(
      parseCustomShortcutMap(
        serializeCustomShortcutMap({
          [commandIds.settingsOpen]: null,
          [commandIds.commandPaletteToggle]: "Mod+P",
        }),
      ),
    ).toEqual({
      [commandIds.commandPaletteToggle]: "Mod+P",
      [commandIds.settingsOpen]: null,
    });
  });

  it("preserves custom shortcut insertion order", () => {
    const serialized = serializeCustomShortcutMap({
      [commandIds.voiceToggleMute]: "Mod+M",
      [commandIds.settingsClose]: "Mod+Shift+,",
    });

    expect(Object.keys(JSON.parse(serialized) as object)).toEqual([
      commandIds.voiceToggleMute,
      commandIds.settingsClose,
    ]);
    expect(
      applyCustomShortcuts(
        getDefaultShortcuts(),
        parseCustomShortcutMap(serialized),
      ).slice(-2).map((binding) => binding.command),
    ).toEqual([
      commandIds.voiceToggleMute,
      commandIds.settingsClose,
    ]);
  });

  it("keeps a newly committed default shortcut at the requested row position", () => {
    const commandOrder: CommandId[] = getDefaultShortcuts()
      .map((binding) => binding.command)
      .filter((commandId) => commandId !== commandIds.commandPaletteToggle);
    commandOrder.push(commandIds.commandPaletteToggle);

    expect(
      orderShortcutBindings(getDefaultShortcuts(), commandOrder).at(-1)?.command,
    ).toBe(commandIds.commandPaletteToggle);
  });

  it("migrates legacy command palette shortcuts to the toggle command", () => {
    expect(
      parseCustomShortcutMap(JSON.stringify({
        "commandPalette.open": "Mod+P",
      })),
    ).toEqual({
      [commandIds.commandPaletteToggle]: "Mod+P",
    });
    expect(
      parseCustomShortcutMap(JSON.stringify({
        "commandPalette.close": "Mod+Shift+P",
      })),
    ).toEqual({
      [commandIds.commandPaletteToggle]: "Mod+Shift+P",
    });
  });
});
