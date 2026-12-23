import { describe, expect, it } from "vitest";
import {
  buildSystemShortcutPresentation,
  type SystemShortcutPresentationInput,
  type SystemShortcutPresentationTranslate,
} from "./system-shortcut-presentation";

const translate: SystemShortcutPresentationTranslate = (
  _key,
  defaultValue,
  options = {},
) =>
  defaultValue
    .replace("{{backend}}", String(options.backend))
    .replace("{{desktop}}", String(options.desktop));

const baseInput: SystemShortcutPresentationInput = {
  usesWaylandPortalUi: false,
  usesDesktopShortcutDialog: false,
  usesSystemShortcutApprovalRequest: false,
  usesHyprlandShortcutConfig: false,
  supportsConfigureUi: false,
  systemShortcutPendingApply: false,
  supportsNativeShortcutToggle: true,
  nativeGlobalShortcutsEnabled: true,
  globalStatusState: "Ready",
  desktopLabel: null,
};

describe("buildSystemShortcutPresentation", () => {
  it("describes native shortcuts and respects the native toggle", () => {
    const presentation = buildSystemShortcutPresentation(
      {
        ...baseInput,
        nativeGlobalShortcutsEnabled: false,
      },
      translate,
    );

    expect(presentation).toMatchObject({
      backendLabel: "Native shortcuts",
      configureLabel: "Configure system shortcuts",
      statusLabel: "Disabled",
    });
    expect(presentation.description).toContain("Native OS-global shortcuts");
    expect(presentation.recordingWarning).toContain("OS-reserved shortcuts");
  });

  it("uses desktop portal dialog copy when the desktop owns assignment", () => {
    const presentation = buildSystemShortcutPresentation(
      {
        ...baseInput,
        usesWaylandPortalUi: true,
        usesDesktopShortcutDialog: true,
        supportsConfigureUi: true,
        systemShortcutPendingApply: true,
        desktopLabel: "GNOME",
      },
      translate,
    );

    expect(presentation.backendLabel).toBe("Desktop portal · GNOME");
    expect(presentation.configureLabel).toBe("Open system shortcut dialog");
    expect(presentation.statusLabel).toBe("Pending system apply");
    expect(presentation.description).toContain("GNOME owns");
    expect(presentation.recordingWarning).toContain("GNOME's shortcut dialog");
  });

  it("uses approval request copy for portal desktops without configure support", () => {
    const presentation = buildSystemShortcutPresentation(
      {
        ...baseInput,
        usesWaylandPortalUi: true,
        usesSystemShortcutApprovalRequest: true,
        globalStatusState: "NeedsSetup",
        desktopLabel: "KDE Plasma",
      },
      translate,
    );

    expect(presentation.configureLabel).toBe("Apply system shortcut request");
    expect(presentation.statusLabel).toBe("Needs setup");
    expect(presentation.description).toContain("apply them through KDE Plasma");
    expect(presentation.recordingWarning).toContain("KDE Plasma will ask");
  });

  it("uses Hyprland manual config copy for Hyprland portal sessions", () => {
    const presentation = buildSystemShortcutPresentation(
      {
        ...baseInput,
        usesWaylandPortalUi: true,
        usesHyprlandShortcutConfig: true,
        desktopLabel: "Hyprland",
      },
      translate,
    );

    expect(presentation.description).toContain("hyprland.lua");
    expect(presentation.recordingWarning).toContain("copy the Lua binds");
  });
});
