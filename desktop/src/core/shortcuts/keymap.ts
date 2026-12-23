import { commandIds } from "@/core/commands/ids";
import type { CommandId } from "@/core/commands/ids";
import type { ShortcutBinding, ShortcutScope } from "./types";

import { isMacShortcutPlatform } from "./normalize-key-event";
import { shortcutBindingKey } from "./shortcut-manager";
import { systemShortcutIsActive, type SystemShortcutSetting } from "./system-shortcut-preferences";

export function getDefaultShortcuts(platform = globalThis.navigator?.platform): ShortcutBinding[] {
  return [
    { keys: "Escape", command: commandIds.dialogClose, scope: "modal" },
    { keys: "Mod+K", command: commandIds.commandPaletteToggle, scope: "global" },
    { keys: "Mod+F", command: commandIds.roomSearchMessages, scope: "room" },
    { keys: "Alt+I", command: commandIds.inboxOpen, scope: "global" },
    { keys: "Alt+Shift+ArrowDown", command: commandIds.roomOpenNextUnread, scope: "global" },
    { keys: "Mod+,", command: commandIds.settingsOpen, scope: "global" },
    { keys: isMacShortcutPlatform(platform) ? "Control+/" : "Mod+/", command: commandIds.showKeyboardShortcuts, scope: "global" },
  ];
}

const shortcutScopesByCommand: Partial<Record<CommandId, ShortcutScope>> = {
  [commandIds.commandPaletteToggle]: "global",
  [commandIds.composerFocus]: "room",
  [commandIds.dialogClose]: "modal",
  [commandIds.inboxOpen]: "global",
  [commandIds.roomOpenNextUnread]: "global",
  [commandIds.roomSearchMessages]: "room",
  [commandIds.settingsClose]: "global",
  [commandIds.settingsOpen]: "global",
};

export type CustomShortcutMap = Partial<Record<CommandId, string | null>>;

const legacyCommandPaletteShortcutIds = [
  "commandPalette.open",
  "commandPalette.close",
] as const;

export function shortcutScopeForCommand(commandId: CommandId): ShortcutScope {
  return shortcutScopesByCommand[commandId] ?? "global";
}

export function commandHasDefaultShortcut(commandId: CommandId): boolean {
  return getDefaultShortcuts().some((binding) => binding.command === commandId);
}

export function parseCustomShortcutMap(raw: unknown): CustomShortcutMap {
  if (typeof raw !== "string" || raw.trim().length === 0) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};

  const parsedMap = parsed as Record<string, unknown>;
  const commandValues = new Set<string>(Object.values(commandIds));
  const map: CustomShortcutMap = {};
  for (const [commandId, keys] of Object.entries(parsedMap)) {
    if (!commandValues.has(commandId)) continue;
    if (keys === null) {
      map[commandId as CommandId] = null;
      continue;
    }
    if (typeof keys !== "string" || keys.trim().length === 0) continue;
    map[commandId as CommandId] = keys.trim();
  }

  if (!Object.hasOwn(map, commandIds.commandPaletteToggle)) {
    const legacyCommandId = legacyCommandPaletteShortcutIds.find((commandId) =>
      Object.hasOwn(parsedMap, commandId));
    const keys = legacyCommandId ? parsedMap[legacyCommandId] : undefined;
    if (keys === null) {
      map[commandIds.commandPaletteToggle] = null;
    } else if (typeof keys === "string" && keys.trim().length > 0) {
      map[commandIds.commandPaletteToggle] = keys.trim();
    }
  }

  return map;
}

export function serializeCustomShortcutMap(map: CustomShortcutMap): string {
  const entries = Object.entries(map).filter(
    (entry): entry is [CommandId, string | null] =>
      entry[1] === null ||
      (typeof entry[1] === "string" && entry[1].trim().length > 0),
  );
  return JSON.stringify(Object.fromEntries(entries));
}

export function applyCustomShortcuts(
  bindings: readonly ShortcutBinding[],
  customShortcuts: CustomShortcutMap,
): ShortcutBinding[] {
  const defaultCommandIds = new Set(bindings.map((binding) => binding.command));
  const applied: ShortcutBinding[] = [];

  for (const binding of bindings) {
    if (!Object.hasOwn(customShortcuts, binding.command)) {
      applied.push(binding);
      continue;
    }

    const customKeys = customShortcuts[binding.command];
    if (typeof customKeys !== "string") continue;
    applied.push({ ...binding, keys: customKeys });
  }

  for (const [commandId, keys] of Object.entries(customShortcuts)) {
    if (typeof keys !== "string" || defaultCommandIds.has(commandId as CommandId)) {
      continue;
    }
    applied.push({
      command: commandId as CommandId,
      keys,
      scope: shortcutScopeForCommand(commandId as CommandId),
    });
  }

  return applied;
}

export function orderShortcutBindings(
  bindings: readonly ShortcutBinding[],
  commandOrder: readonly CommandId[],
): ShortcutBinding[] {
  if (commandOrder.length === 0) return [...bindings];

  const bindingsByCommand = new Map(
    bindings.map((binding) => [binding.command, binding]),
  );
  const ordered = commandOrder.flatMap((commandId) => {
    const binding = bindingsByCommand.get(commandId);
    if (!binding) return [];
    bindingsByCommand.delete(commandId);
    return [binding];
  });
  return [...ordered, ...bindingsByCommand.values()];
}


export function resolveFocusedShortcuts(
  custom: CustomShortcutMap,
  system: readonly SystemShortcutSetting[],
  platform = globalThis.navigator?.platform,
): ShortcutBinding[] {
  const suppressed = new Set(system.filter(systemShortcutIsActive).map(setting => setting.commandId));
  const bindings = applyCustomShortcuts(getDefaultShortcuts(platform), custom)
    .filter(binding => !suppressed.has(binding.command));
  // A saved assignment owns its chord ahead of a newly introduced default.
  // Scope remains part of the key so room and global actions can share a chord.
  const winners = new Map<string, ShortcutBinding>();
  for (const binding of bindings) {
    const key = shortcutBindingKey(binding);
    const previous = winners.get(key);
    if (!previous || (Object.hasOwn(custom, binding.command) && !Object.hasOwn(custom, previous.command))) {
      winners.set(key, binding);
    }
  }
  return bindings.filter(binding => winners.get(shortcutBindingKey(binding)) === binding);
}
