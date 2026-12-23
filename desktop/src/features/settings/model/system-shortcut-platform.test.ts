import { describe, expect, it } from "vitest";
import {
  describeLinuxDesktopEnvironment,
  isLinuxPlatform,
  isMacPlatform,
  linuxSystemShortcutUiCapabilities,
  linuxUsesNativeMouseShortcutBackend,
} from "./system-shortcut-platform";

describe("desktop platform detection", () => {
  it("recognizes Linux and Mac platform strings", () => {
    expect(isLinuxPlatform("Linux x86_64")).toBe(true);
    expect(isLinuxPlatform("MacIntel")).toBe(false);
    expect(isMacPlatform("MacIntel")).toBe(true);
    expect(isMacPlatform("Linux x86_64")).toBe(false);
  });
});

describe("describeLinuxDesktopEnvironment", () => {
  it("recognizes desktop environments that own portal shortcut dialogs", () => {
    expect(describeLinuxDesktopEnvironment("KDE")?.kind).toBe("kde");
    expect(describeLinuxDesktopEnvironment("GNOME:GNOME-Classic")?.kind).toBe(
      "gnome",
    );
  });

  it("keeps Hyprland distinct from desktop-dialog environments", () => {
    expect(describeLinuxDesktopEnvironment("Hyprland")).toEqual({
      kind: "hyprland",
      label: "Hyprland",
    });
    expect(describeLinuxDesktopEnvironment("sway")?.kind).toBe("sway");
  });
});

describe("linuxSystemShortcutUiCapabilities", () => {
  it("keeps Hyprland on the manual config helper path without a v2 portal", () => {
    expect(linuxSystemShortcutUiCapabilities("Hyprland", false)).toMatchObject({
      usesDesktopShortcutDialog: false,
      usesHyprlandShortcutConfig: true,
      showHyprlandConfigHelpers: true,
      showSystemShortcutRequestButton: false,
    });
  });

  it("uses an approval request for KDE and GNOME portal v1 sessions", () => {
    expect(linuxSystemShortcutUiCapabilities("KDE", false)).toMatchObject({
      usesDesktopShortcutDialog: false,
      usesSystemShortcutApprovalRequest: true,
      showHyprlandConfigHelpers: false,
      showSystemShortcutRequestButton: true,
    });
    expect(linuxSystemShortcutUiCapabilities("GNOME", false)).toMatchObject({
      usesDesktopShortcutDialog: false,
      usesSystemShortcutApprovalRequest: true,
      showHyprlandConfigHelpers: false,
      showSystemShortcutRequestButton: true,
    });
  });

  it("allows a direct configure button when any portal exposes v2 configure", () => {
    expect(linuxSystemShortcutUiCapabilities("sway", true)).toMatchObject({
      usesDesktopShortcutDialog: true,
      usesSystemShortcutApprovalRequest: false,
      showHyprlandConfigHelpers: false,
      showSystemShortcutRequestButton: true,
    });
  });

  it("keeps native mouse recording only for desktops without portal mouse support", () => {
    expect(linuxUsesNativeMouseShortcutBackend("hyprland")).toBe(false);
    expect(linuxUsesNativeMouseShortcutBackend("sway")).toBe(false);
    expect(linuxUsesNativeMouseShortcutBackend("gnome")).toBe(true);
    expect(linuxUsesNativeMouseShortcutBackend(null)).toBe(true);
  });
});
