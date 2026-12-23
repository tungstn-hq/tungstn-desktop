import { getCommand } from "@/core/commands/registry";
import type { CommandId } from "@/core/commands/ids";
import type { ShortcutBinding, ShortcutScope, ShortcutScopeState } from "./types";

export function hasOpenShortcutModal(): boolean {
  return document.querySelector("[role='dialog'], [role='alertdialog'], [data-shortcut-scope='modal']") !== null;
}

export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined") return false;
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return target.matches("input, textarea, select");
}

function isComposerTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined") return false;
  if (!(target instanceof HTMLElement)) return false;
  return target.closest("[data-command-target='composer-input']") !== null;
}

export const shellModalScopes = ["modal", "global"] as const;

export function getActiveShortcutScopes(state: ShortcutScopeState): ShortcutScope[] {
  if (typeof Element !== "undefined" && state.target instanceof Element && state.target.closest("[data-shortcut-scope='modal']")) {
    // Shell dialogs own focus. A room behind the palette must not intercept
    // Enter or its navigation keys when a room action has been rebound there.
    return [...shellModalScopes];
  }
  const scopes: ShortcutScope[] = [];

  if (state.hasOpenModal) scopes.push("modal");
  if (isComposerTarget(state.target)) scopes.push("composer");
  if (state.hasActiveVoiceSession) scopes.push("voice");
  if (state.activeRoomId !== null) scopes.push("room");
  scopes.push("global");

  return scopes;
}

export function findShortcutBinding(
  bindings: readonly ShortcutBinding[],
  keys: string,
  activeScopes: readonly ShortcutScope[],
): ShortcutBinding | undefined {
  for (const scope of activeScopes) {
    const binding = bindings.find((entry) => entry.scope === scope && entry.keys === keys);
    if (binding) return binding;
  }
  return undefined;
}

// Choose the highest-priority scope first. If that command cannot run in an
// editable field the event reaches the field's own handler, not a lower scope.
export function matchFocusedShortcut(
  bindings: readonly ShortcutBinding[],
  keys: string,
  scopes: readonly ShortcutScope[],
  editable: boolean,
) {
  const binding = findShortcutBinding(bindings, keys, scopes);
  if (!binding) return;
  const command = getCommand(binding.command);
  if (!command || (editable && !command.allowInEditable)) return;
  return { binding, command };
}

export function shortcutBindingKey(binding: Pick<ShortcutBinding, "scope" | "keys">): string {
  return `${binding.scope}:${binding.keys}`;
}

export function commandIdsForShortcuts(bindings: readonly ShortcutBinding[]): CommandId[] {
  return bindings.map((binding) => binding.command);
}
