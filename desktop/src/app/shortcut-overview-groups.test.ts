import { describe, expect, it } from "vitest";
import i18n from "i18next";
import { commandIds } from "@/core/commands/ids";
import { resolveFocusedShortcuts } from "@/core/shortcuts/keymap";
import { registerAppCommands } from "./register-app-commands";
import { buildShortcutOverview } from "./shortcut-overview-groups";

registerAppCommands();
describe("shortcut overview binding sources", () => {
  it("keeps saved assignments ahead of defaults and preserves context-specific reuse", () => {
    const bindings = resolveFocusedShortcuts({
      [commandIds.settingsClose]: "Control+/",
      [commandIds.composerFocus]: "Control+/",
      [commandIds.settingsOpen]: null,
    }, [], "MacIntel");
    expect(bindings.filter(row => row.keys === "Control+/").map(row => [row.command, row.scope])).toEqual([
      [commandIds.settingsClose, "global"], [commandIds.composerFocus, "room"],
    ]);
    expect(bindings.map(binding => binding.command)).not.toContain(commandIds.settingsOpen);
  });

  it("filters each fixed chord in its focus context and keeps native menu accelerators", () => {
    const overview = (bindings: ReturnType<typeof resolveFocusedShortcuts>) => buildShortcutOverview(i18n.t, {
      bindings, platform: "Linux", systemSettings: [], systemEnabled: false, pushToTalkEnabled: false,
      desktop: [{ label: "Reload", keys: "CmdOrCtrl+R" }],
      status: { state: "Ready", canConfigure: false, message: null, version: null, shortcuts: [] },
    });
    const rows = overview(resolveFocusedShortcuts({
      [commandIds.composerFocus]: "Enter",
      [commandIds.settingsOpen]: "ArrowDown", // global, unavailable in editable fields
      [commandIds.showKeyboardShortcuts]: "PageDown", // yields to a modal
    }, []));
    const chords = (group: string, action: string) => rows.find(section => section.label === group)
      ?.rows.find(row => row.label === action)?.chords;
    expect(chords("Message composer", "Send message")).toBeUndefined();
    expect(chords("Composer suggestions", "Choose the selected suggestion")).toEqual(["Tab"]);
    expect(chords("Composer suggestions", "Next suggestion")).toEqual(["ArrowDown"]);
    expect(chords("Command palette", "Move down one page")).toEqual(["PageDown"]);
    expect(chords("Command palette", "Open the selected result")).toEqual(["Enter"]);
    expect(chords("Space contents", "Next row")).toBeUndefined();
    expect(chords("Space contents", "Open the selected room, space or preview")).toEqual(["Enter"]);
    expect(chords("Emoji picker", "Move through emoji")).toEqual(["ArrowLeft", "ArrowRight", "ArrowUp"]);
    expect(chords("Desktop window", "Reload")).toEqual(["CmdOrCtrl+R"]);
  });

  it("shows assigned keyboard and hold/mouse triggers while other system commands await registration", () => {
    const assignments = [
      { commandId: commandIds.voiceToggleMute, preferredTrigger: "CTRL+M", enabled: true },
      { commandId: commandIds.voicePushToTalk, preferredTrigger: "MouseBack", enabled: true },
      { commandId: commandIds.voiceLeaveCall, preferredTrigger: "CTRL+H", enabled: true },
      { commandId: commandIds.voiceToggleDeafen, preferredTrigger: "CTRL+D", enabled: false },
    ];
    const options = {
      platform: "Linux", desktop: [], systemSettings: assignments, systemEnabled: true, pushToTalkEnabled: true,
      bindings: resolveFocusedShortcuts({ [commandIds.voiceToggleMute]: "Mod+M" }, assignments),
      status: { pendingApply: true, state: "NeedsSetup" as const, version: 2, canConfigure: false, message: null, shortcuts: assignments.map(setting => ({
        commandId: setting.commandId, preferredTrigger: setting.preferredTrigger, description: "",
        bound: setting.commandId !== commandIds.voiceLeaveCall,
        triggerDescription: setting.commandId === commandIds.voiceToggleMute ? "<Control><Alt>M" : setting.preferredTrigger,
      })) },
    };
    const groups = buildShortcutOverview(i18n.t, options);
    expect(groups.find(group => group.label === "System-wide")?.rows).toEqual([
      { label: "Toggle mute", chords: ["<Control><Alt>M"], hold: false },
      { label: "Push to talk", chords: ["MouseBack"], hold: true },
    ]);
    expect(groups.find(group => group.label === "Focused window")!.rows.some(row => row.label === "Toggle mute")).toBe(false);
    expect(buildShortcutOverview(i18n.t, { ...options, systemEnabled: false }).some(group => group.label === "System-wide")).toBe(false);
  });
});
