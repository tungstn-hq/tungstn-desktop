import type { TFunction } from "i18next";
import { sidebarChords } from "@/components/ui/sidebar-shortcut";
import { panelShortcutGroups } from "@/components/ui/panel-shortcuts";
import { translateCommandTitle } from "@/core/commands/command-title";
import { type CommandId, commandIds } from "@/core/commands/ids";
import { getCommand } from "@/core/commands/registry";
import type { SystemShortcutSetting } from "@/core/shortcuts/system-shortcut-preferences";
import { matchFocusedShortcut, shellModalScopes } from "@/core/shortcuts/shortcut-manager";
import type { ShortcutBinding, ShortcutScope } from "@/core/shortcuts/types";
import type { GlobalShortcutsStatus } from "@/core/types";
import { paletteShortcutGroups } from "@/features/shell/components/palette-shortcuts";
import { spaceTreeShortcutGroups } from "@/features/spaces/contents/components/space-tree-shortcuts";
import { timelineShortcutGroups } from "@/features/timeline/components/timeline-shortcuts";

interface ShortcutRow {
  label: string;
  chords: readonly string[];
  hold?: boolean;
}

export interface ShortcutGroup {
  label: string;
  rows: readonly ShortcutRow[];
}

interface OverviewOptions {
  bindings: readonly ShortcutBinding[];
  systemSettings: readonly SystemShortcutSetting[];
  status: GlobalShortcutsStatus;
  systemEnabled: boolean;
  pushToTalkEnabled: boolean;
  desktop: readonly { label: string; keys: string }[];
  platform: string;
}

// Describe the named surface even when the overview is opened from Inbox.
const fixedTargets = {
  window: { scopes: ["global"], editable: false },
  room: { scopes: ["room", "global"], editable: false },
  composer: { scopes: ["composer", "room", "global"], editable: true },
  palette: { scopes: shellModalScopes, editable: true },
} as const satisfies Record<string, { scopes: readonly ShortcutScope[]; editable: boolean }>;

function availableFixedChords(
  chords: readonly string[],
  target: keyof typeof fixedTargets,
  bindings: readonly ShortcutBinding[],
): string[] {
  const { scopes, editable } = fixedTargets[target];
  return chords.filter(keys => {
    const match = matchFocusedShortcut(bindings, keys, scopes, editable);
    if (!match) return true;
    const { command } = match;
    // The overview command yields to an existing modal. Settings-close only
    // owns keys while settings are open. None of these fixed controls are there.
    if (command.id === commandIds.showKeyboardShortcuts && target === "palette") return true;
    if (command.id === commandIds.settingsClose) return true;
    // Availability of these window commands is independent of the focus target.
    if (
      command.domain === "voice"
      || command.domain === "soundboard"
      || command.id === commandIds.roomOpenNextUnread
    ) {
      return !command.canRun?.({ source: "keyboard", activeRoomId: null, target: null });
    }
    return false;
  });
}

export function buildShortcutOverview(t: TFunction, options: OverviewOptions): ShortcutGroup[] {
  const { bindings, systemSettings, status, systemEnabled, desktop, platform } = options;
  const contexts = {
    global: t("shortcuts.context.global", { defaultValue: "Focused window" }),
    room: t("shortcuts.context.room", { defaultValue: "In a room" }),
    modal: t("shortcuts.context.modal", { defaultValue: "Dialogs" }),
    voice: t("shortcuts.context.voice", { defaultValue: "During a call" }),
    composer: t("shortcuts.context.composer", { defaultValue: "Message composer" }),
    settings: t("shortcuts.context.settings", { defaultValue: "In settings" }),
  };
  const groups = new Map<string, ShortcutRow[]>();
  const append = (label: string, ...rows: ShortcutRow[]) => {
    if (!rows.length) return;
    const existing = groups.get(label);
    if (existing) existing.push(...rows);
    else groups.set(label, rows);
  };
  for (const binding of bindings) {
    const command = getCommand(binding.command);
    if (!command || (command.id === commandIds.voicePushToTalk && !options.pushToTalkEnabled)) continue;
    let scope: keyof typeof contexts = binding.scope;
    if (command.domain === "voice" || command.domain === "soundboard") {
      scope = "voice";
    } else if (command.id === commandIds.settingsClose) {
      scope = "settings";
    }
    append(contexts[scope], { label: translateCommandTitle(t, command), chords: [binding.keys], hold: command.shortcutBehavior === "hold" });
  }

  const sidebar = availableFixedChords(sidebarChords(platform), "window", bindings);
  if (sidebar.length) append(contexts.global, { label: t("common.actions.toggleSidebar", { defaultValue: "Toggle Sidebar" }), chords: sidebar });

  for (const group of [...timelineShortcutGroups(t), ...spaceTreeShortcutGroups(t), ...paletteShortcutGroups(t), ...panelShortcutGroups(t)]) {
    for (const row of group.rows) {
      const chords = availableFixedChords(row.chords, group.target, bindings);
      if (chords.length) append(group.label, { ...row, chords });
    }
  }

  // A pending portal request can coexist with previously confirmed assignments.
  // Only the platform-reported, bound trigger represents a working shortcut.
  if (systemEnabled && (status.state === "Ready" || status.state === "NeedsSetup")) {
    const activeSettings = new Map(systemSettings.filter(setting => setting.enabled).map(setting => [setting.commandId, setting]));
    for (const reported of status.shortcuts) {
      const setting = activeSettings.get(reported.commandId as CommandId);
      const keys = reported.triggerDescription?.trim();
      if (!setting || reported.preferredTrigger !== setting.preferredTrigger || !reported.bound || reported.unsupportedReason || !keys) continue;
      const command = getCommand(setting.commandId);
      if (!command || (command.id === commandIds.voicePushToTalk && !options.pushToTalkEnabled)) continue;
      append(t("shortcuts.context.system", { defaultValue: "System-wide" }), {
        label: translateCommandTitle(t, command), chords: [keys], hold: command.shortcutBehavior === "hold",
      });
    }
  }
  for (const shortcut of desktop) {
    append(t("shortcuts.context.desktop", { defaultValue: "Desktop window" }), { label: shortcut.label, chords: [shortcut.keys] });
  }
  return [...groups].map(([label, rows]) => ({ label, rows }));
}
