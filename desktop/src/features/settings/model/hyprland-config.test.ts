import { describe, expect, it } from "vitest";
import { registerAppCommands } from "@/app/register-app-commands";
import { commandIds } from "@/core/commands/ids";
import { buildHyprlandConfig } from "./hyprland-config";
import type { SystemShortcutSetting } from "./system-shortcut-settings";

registerAppCommands();

describe("buildHyprlandConfig", () => {
  it("renders Hyprland Lua global binds", () => {
    const settings: SystemShortcutSetting[] = [
      {
        commandId: commandIds.voiceToggleMute,
        preferredTrigger: "CTRL+SHIFT+m",
        enabled: true,
      },
    ];

    expect(buildHyprlandConfig(settings, "lua")).toBe(
      'hl.bind("CTRL + SHIFT + M", hl.dsp.global("chat.tungstn:voice.toggleMute"))',
    );
  });

  it("renders existing GTK-style portal triggers for Hyprland config", () => {
    const settings: SystemShortcutSetting[] = [
      {
        commandId: commandIds.voiceToggleMute,
        preferredTrigger: "<Control><Shift>M",
        enabled: true,
      },
    ];

    expect(buildHyprlandConfig(settings, "lua")).toBe(
      'hl.bind("CTRL + SHIFT + M", hl.dsp.global("chat.tungstn:voice.toggleMute"))',
    );
  });

  it("renders Lua mouse binds as non-consuming", () => {
    const settings: SystemShortcutSetting[] = [
      {
        commandId: commandIds.voiceToggleMute,
        preferredTrigger: "MouseBack",
        enabled: true,
      },
    ];

    expect(buildHyprlandConfig(settings, "lua")).toBe(
      'hl.bind("mouse:275", hl.dsp.global("chat.tungstn:voice.toggleMute"), {\n    non_consuming = true,\n})',
    );
  });

  it("lets the portal global bind emit both hold phases", () => {
    const settings: SystemShortcutSetting[] = [
      {
        commandId: commandIds.voicePushToTalk,
        preferredTrigger: "MouseBack",
        enabled: true,
      },
    ];

    expect(buildHyprlandConfig(settings, "lua")).toBe(
      'hl.bind("mouse:275", hl.dsp.global("chat.tungstn:voice.pushToTalk"), {\n    non_consuming = true,\n})',
    );
  });

  it("renders Hyprlang binds for legacy config files", () => {
    const settings: SystemShortcutSetting[] = [
      {
        commandId: commandIds.voiceToggleMute,
        preferredTrigger: "CTRL+SHIFT+m",
        enabled: true,
      },
      {
        commandId: commandIds.voicePushToTalk,
        preferredTrigger: "MouseBack",
        enabled: true,
      },
    ];

    expect(buildHyprlandConfig(settings, "hyprlang")).toBe(
      [
        "bind = CTRL_SHIFT, M, global, chat.tungstn:voice.toggleMute",
        "bindn = , mouse:275, global, chat.tungstn:voice.pushToTalk",
      ].join("\n"),
    );
  });
});
