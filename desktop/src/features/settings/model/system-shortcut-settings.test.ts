import { describe, expect, it } from "vitest";
import {
  commandIds,
  soundboardGlobalShortcutCommandIds,
} from "@/core/commands/ids";
import {
  createDraftSystemShortcutRow,
  defaultSystemShortcutSettings,
  keyboardShortcutsWithoutActiveSystemShortcuts,
  normalizeSystemShortcutTrigger,
  parseSystemShortcutSettings,
  removeDraftSystemShortcutRow,
  serializeSystemShortcutSettings,
  systemShortcutSettingWithTrigger,
  systemShortcutTriggerIsDuplicate,
  systemShortcutTriggerIsMouse,
  systemShortcutsWithEnabled,
  systemShortcutsWithReassignedCommand,
  systemShortcutsWithoutCommand,
  updateDraftSystemShortcutRows,
  upsertSystemShortcut,
  type DraftSystemShortcutRow,
  type SystemShortcutSetting,
} from "./system-shortcut-settings";

describe("parseSystemShortcutSettings", () => {
  it("falls back to defaults for invalid persisted values", () => {
    expect(parseSystemShortcutSettings("not json")).toBe(
      defaultSystemShortcutSettings,
    );
    expect(parseSystemShortcutSettings(null)).toBe(defaultSystemShortcutSettings);
  });

  it("normalizes persisted rows and skips duplicate or unknown commands", () => {
    const settings = parseSystemShortcutSettings(
      JSON.stringify([
        {
          commandId: commandIds.voiceToggleMute,
          preferredTrigger: "CTRL+SHIFT+m",
          enabled: true,
        },
        {
          commandId: commandIds.voiceToggleMute,
          preferredTrigger: "CTRL+SHIFT+x",
          enabled: true,
        },
        {
          commandId: "unknown.command",
          preferredTrigger: "CTRL+SHIFT+u",
          enabled: true,
        },
        {
          commandId: commandIds.voiceToggleDeafen,
          preferredTrigger: "   ",
          enabled: false,
        },
      ]),
    );

    expect(settings).toEqual([
      {
        commandId: commandIds.voiceToggleMute,
        preferredTrigger: "CTRL+SHIFT+m",
        enabled: true,
      },
      {
        commandId: commandIds.voiceToggleDeafen,
        preferredTrigger: null,
        enabled: false,
      },
    ]);
  });

  it("does not enable soundboard commands by default while accepting user-configured soundboard bindings", () => {
    for (const id of soundboardGlobalShortcutCommandIds) {
      expect(
        defaultSystemShortcutSettings.some((setting) => setting.commandId === id),
      ).toBe(false);
    }

    const parsed = parseSystemShortcutSettings(
      JSON.stringify([
        {
          commandId: commandIds.soundboardFavorite1,
          preferredTrigger: "CTRL+ALT+1",
          enabled: true,
        },
        {
          commandId: commandIds.soundboardStopAll,
          preferredTrigger: "CTRL+ALT+0",
          enabled: true,
        },
      ]),
    );
    expect(parsed).toEqual([
      {
        commandId: commandIds.soundboardFavorite1,
        preferredTrigger: "CTRL+ALT+1",
        enabled: true,
      },
      {
        commandId: commandIds.soundboardStopAll,
        preferredTrigger: "CTRL+ALT+0",
        enabled: true,
      },
    ]);
  });
});

describe("serializeSystemShortcutSettings", () => {
  it("persists the stable shortcut settings shape", () => {
    expect(
      serializeSystemShortcutSettings([
        {
          commandId: commandIds.voiceToggleMute,
          preferredTrigger: "CTRL+SHIFT+m",
          enabled: false,
        },
      ]),
    ).toBe(
      JSON.stringify([
        {
          commandId: commandIds.voiceToggleMute,
          preferredTrigger: "CTRL+SHIFT+m",
          enabled: false,
        },
      ]),
    );
  });
});

describe("system shortcut edits", () => {
  it("creates, updates, and removes draft rows", () => {
    const draft = createDraftSystemShortcutRow("draft-1");
    expect(draft).toEqual({
      id: "draft-1",
      commandId: null,
      preferredTrigger: null,
      enabled: true,
    });

    const updated = updateDraftSystemShortcutRows([draft], "draft-1", {
      commandId: commandIds.voiceToggleMute,
      preferredTrigger: "CTRL+SHIFT+m",
      enabled: false,
    });
    expect(updated).toEqual([
      {
        id: "draft-1",
        commandId: commandIds.voiceToggleMute,
        preferredTrigger: "CTRL+SHIFT+m",
        enabled: false,
      },
    ]);
    expect(removeDraftSystemShortcutRow(updated, "draft-1")).toEqual([]);
  });

  it("upserts existing settings in place and appends new settings", () => {
    const existing: SystemShortcutSetting[] = [
      {
        commandId: commandIds.voiceToggleMute,
        preferredTrigger: "CTRL+SHIFT+m",
        enabled: true,
      },
    ];

    expect(
      upsertSystemShortcut(existing, {
        commandId: commandIds.voiceToggleMute,
        preferredTrigger: "CTRL+ALT+m",
        enabled: false,
      }),
    ).toEqual([
      {
        commandId: commandIds.voiceToggleMute,
        preferredTrigger: "CTRL+ALT+m",
        enabled: false,
      },
    ]);

    expect(
      upsertSystemShortcut(existing, {
        commandId: commandIds.voiceToggleDeafen,
        preferredTrigger: "CTRL+SHIFT+d",
        enabled: true,
      }),
    ).toHaveLength(2);
  });

  it("builds and updates settings while preserving existing row state", () => {
    const existing: SystemShortcutSetting[] = [
      {
        commandId: commandIds.voiceToggleMute,
        preferredTrigger: "CTRL+SHIFT+m",
        enabled: false,
      },
      {
        commandId: commandIds.voiceLeaveCall,
        preferredTrigger: "CTRL+SHIFT+h",
        enabled: true,
      },
    ];

    expect(
      systemShortcutSettingWithTrigger(
        existing,
        commandIds.voiceToggleMute,
        "CTRL+ALT+m",
      ),
    ).toEqual({
      commandId: commandIds.voiceToggleMute,
      preferredTrigger: "CTRL+ALT+m",
      enabled: false,
    });

    expect(
      systemShortcutsWithReassignedCommand(
        existing,
        commandIds.voiceToggleMute,
        commandIds.voiceToggleDeafen,
      ),
    ).toEqual([
      {
        commandId: commandIds.voiceToggleDeafen,
        preferredTrigger: "CTRL+SHIFT+m",
        enabled: false,
      },
      {
        commandId: commandIds.voiceLeaveCall,
        preferredTrigger: "CTRL+SHIFT+h",
        enabled: true,
      },
    ]);

    expect(
      systemShortcutsWithEnabled(
        existing,
        commandIds.voiceLeaveCall,
        false,
      ),
    ).toEqual([
      existing[0],
      {
        commandId: commandIds.voiceLeaveCall,
        preferredTrigger: "CTRL+SHIFT+h",
        enabled: false,
      },
    ]);

    expect(
      systemShortcutsWithoutCommand(existing, commandIds.voiceToggleMute),
    ).toEqual([existing[1]]);
  });

  it("removes focused shortcuts that are active as system shortcuts", () => {
    expect(
      keyboardShortcutsWithoutActiveSystemShortcuts(
        {
          [commandIds.voiceToggleMute]: "Mod+M",
          [commandIds.commandPaletteToggle]: "Mod+K",
        },
        [
          {
            commandId: commandIds.voiceToggleMute,
            preferredTrigger: "CTRL+SHIFT+m",
            enabled: true,
          },
          {
            commandId: commandIds.voiceToggleDeafen,
            preferredTrigger: null,
            enabled: true,
          },
        ],
      ),
    ).toEqual({
      [commandIds.commandPaletteToggle]: "Mod+K",
    });
  });
});

describe("system shortcut trigger matching", () => {
  it("normalizes portal and focused shortcut syntax to the same identity", () => {
    expect(normalizeSystemShortcutTrigger("<Control><Shift>M")).toBe(
      "ctrl+shift+m",
    );
    expect(normalizeSystemShortcutTrigger("CTRL+SHIFT+m")).toBe(
      "ctrl+shift+m",
    );
  });

  it("detects duplicate settings and drafts while ignoring the edited row", () => {
    const settings: SystemShortcutSetting[] = [
      {
        commandId: commandIds.voiceToggleMute,
        preferredTrigger: "<Control><Shift>M",
        enabled: true,
      },
    ];
    const drafts: DraftSystemShortcutRow[] = [
      {
        id: "draft-1",
        commandId: commandIds.voiceToggleDeafen,
        preferredTrigger: "ALT+MouseBack",
        enabled: true,
      },
    ];

    expect(
      systemShortcutTriggerIsDuplicate(
        "CTRL+SHIFT+m",
        { kind: "draft", draftId: "draft-2" },
        settings,
        drafts,
      ),
    ).toBe(true);
    expect(
      systemShortcutTriggerIsDuplicate(
        "ALT+MouseBack",
        { kind: "setting", commandId: commandIds.voiceLeaveCall },
        settings,
        drafts,
      ),
    ).toBe(true);
    expect(
      systemShortcutTriggerIsDuplicate(
        "CTRL+SHIFT+m",
        { kind: "setting", commandId: commandIds.voiceToggleMute },
        settings,
        drafts,
      ),
    ).toBe(false);
  });

  it("recognizes mouse-button system triggers", () => {
    expect(systemShortcutTriggerIsMouse("ALT+MouseBack")).toBe(true);
    expect(systemShortcutTriggerIsMouse("<Control><Shift>M")).toBe(false);
  });
});
