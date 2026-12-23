import { describe, expect, it } from "vitest";
import { commandIds } from "@/core/commands/ids";
import {
  portalTriggerFromFocusedShortcutForPlatform,
  shortcutFromNativeTrigger,
  shortcutFlashRowsForCommand,
  shortcutFlashRowsForShortcut,
  systemShortcutDisplayTrigger,
} from "./shortcut-trigger-conversion";

describe("portalTriggerFromFocusedShortcutForPlatform", () => {
  it("converts focused browser keyboard shortcuts to portal trigger syntax", () => {
    expect(
      portalTriggerFromFocusedShortcutForPlatform(
        "Mod+Shift+M",
        "Linux x86_64",
      ),
    ).toBe("CTRL+SHIFT+m");
  });

  it("preserves mouse button names for portal shortcut requests", () => {
    expect(
      portalTriggerFromFocusedShortcutForPlatform(
        "Alt+MouseBack",
        "Linux x86_64",
      ),
    ).toBe("ALT+MouseBack");
  });

  it.each([
    ["Mod", "Linux x86_64", "Control"],
    ["Super", "Linux x86_64", "Meta"],
    ["Mod", "MacIntel", "Meta"],
    ["Control", "MacIntel", "Control"],
    ["Alt", "Win32", "Alt"],
    ["Shift", "Linux x86_64", "Shift"],
  ])(
    "converts the focused modifier %s on %s to the native key %s",
    (shortcut, platform, trigger) => {
      expect(
        portalTriggerFromFocusedShortcutForPlatform(shortcut, platform),
      ).toBe(trigger);
    },
  );
});

describe("shortcutFromNativeTrigger", () => {
  it.each([
    ["Control", "Win32", "Mod"],
    ["Meta", "Win32", "Super"],
    ["Meta", "MacIntel", "Mod"],
    ["Control", "MacIntel", "Control"],
    ["Alt", "Linux x86_64", "Alt"],
    ["Shift", "Linux x86_64", "Shift"],
  ])(
    "converts the native modifier %s on %s to the focused key %s",
    (trigger, platform, shortcut) => {
      expect(shortcutFromNativeTrigger(trigger, platform)).toBe(shortcut);
    },
  );
});

describe("shortcutFlashRowsForShortcut", () => {
  it("matches exact focused keyboard shortcuts without treating modifier supersets as overlapping", () => {
    expect(
      shortcutFlashRowsForShortcut(
        "Mod+Shift+P",
        [
          { rowKey: "plain", keyboardShortcut: "Mod+P" },
          { rowKey: "shifted", keyboardShortcut: "Mod+Shift+P" },
        ],
        "Linux x86_64",
      ),
    ).toEqual(["shifted"]);
  });

  it("matches system triggers across focused and portal syntax", () => {
    expect(
      shortcutFlashRowsForShortcut(
        "Mod+Shift+M",
        [{ rowKey: "mute", systemTrigger: "<Control><Shift>M" }],
        "Linux x86_64",
      ),
    ).toEqual(["mute"]);
  });

  it("matches command events emitted by system shortcuts", () => {
    expect(
      shortcutFlashRowsForCommand(commandIds.voiceToggleMute, [
        {
          rowKey: "mute",
          commandId: commandIds.voiceToggleMute,
          systemTrigger: "CTRL+SHIFT+m",
        },
        {
          rowKey: "deafen",
          commandId: commandIds.voiceToggleDeafen,
          systemTrigger: "CTRL+SHIFT+d",
        },
      ]),
    ).toEqual(["mute"]);
  });
});

describe("systemShortcutDisplayTrigger", () => {
  it("shows the requested trigger while portal v1 approval is pending", () => {
    expect(
      systemShortcutDisplayTrigger({
        preferredTrigger: "CTRL+SHIFT+y",
        statusTriggerDescription: "<Meta><Shift>M",
        usesDesktopDialogForRow: false,
        usesSystemShortcutApprovalRequest: true,
        systemShortcutPendingApply: true,
      }),
    ).toBe("CTRL+SHIFT+y");
  });

  it("shows the desktop-owned assignment for portal v1 rows after apply", () => {
    expect(
      systemShortcutDisplayTrigger({
        preferredTrigger: "CTRL+SHIFT+y",
        statusTriggerDescription: "<Meta><Shift>M",
        usesDesktopDialogForRow: false,
        usesSystemShortcutApprovalRequest: true,
        systemShortcutPendingApply: false,
      }),
    ).toBe("<Meta><Shift>M");
  });

  it("shows the desktop-owned assignment for portal v2 dialog rows", () => {
    expect(
      systemShortcutDisplayTrigger({
        preferredTrigger: "CTRL+SHIFT+y",
        statusTriggerDescription: "<Meta><Shift>M",
        usesDesktopDialogForRow: true,
        usesSystemShortcutApprovalRequest: false,
        systemShortcutPendingApply: false,
      }),
    ).toBe("<Meta><Shift>M");
  });
});
