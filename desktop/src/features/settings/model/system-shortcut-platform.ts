export type LinuxDesktopEnvironmentKind =
  | "gnome"
  | "kde"
  | "hyprland"
  | "sway"
  | "other";

export interface LinuxDesktopEnvironment {
  kind: LinuxDesktopEnvironmentKind;
  label: string;
}

export interface LinuxSystemShortcutUiCapabilities {
  desktopEnvironment: LinuxDesktopEnvironment | null;
  usesDesktopShortcutDialog: boolean;
  usesSystemShortcutApprovalRequest: boolean;
  usesHyprlandShortcutConfig: boolean;
  showHyprlandConfigHelpers: boolean;
  showSystemShortcutRequestButton: boolean;
}

export function isLinuxPlatform(platform = navigator.platform): boolean {
  return /Linux/i.test(platform);
}

export function isMacPlatform(platform = navigator.platform): boolean {
  return /Mac/i.test(platform);
}

export function describeLinuxDesktopEnvironment(
  value: string | null | undefined,
): LinuxDesktopEnvironment | null {
  const parts = (value ?? "")
    .split(":")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return null;

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower.includes("gnome")) return { kind: "gnome", label: "GNOME" };
    if (lower.includes("kde") || lower.includes("plasma")) {
      return { kind: "kde", label: "KDE Plasma" };
    }
    if (lower.includes("hyprland")) {
      return { kind: "hyprland", label: "Hyprland" };
    }
    if (lower.includes("sway")) return { kind: "sway", label: "Sway" };
  }

  return { kind: "other", label: parts[0] ?? value ?? "Linux" };
}

export function linuxSystemShortcutUiCapabilities(
  desktopEnvironmentValue: string | null | undefined,
  canConfigure: boolean,
): LinuxSystemShortcutUiCapabilities {
  const desktopEnvironment = describeLinuxDesktopEnvironment(
    desktopEnvironmentValue,
  );
  const desktopHandlesPortalShortcuts =
    desktopEnvironment?.kind === "gnome" || desktopEnvironment?.kind === "kde";
  const usesHyprlandShortcutConfig = desktopEnvironment?.kind === "hyprland";
  const usesDesktopShortcutDialog = canConfigure && !usesHyprlandShortcutConfig;
  const usesSystemShortcutApprovalRequest =
    desktopHandlesPortalShortcuts && !canConfigure;

  return {
    desktopEnvironment,
    usesDesktopShortcutDialog,
    usesSystemShortcutApprovalRequest,
    usesHyprlandShortcutConfig,
    showHyprlandConfigHelpers:
      desktopEnvironment === null || desktopEnvironment.kind === "hyprland",
    showSystemShortcutRequestButton:
      usesDesktopShortcutDialog || usesSystemShortcutApprovalRequest,
  };
}

export function linuxUsesNativeMouseShortcutBackend(
  desktopKind: LinuxDesktopEnvironmentKind | null | undefined,
): boolean {
  return desktopKind !== "hyprland" && desktopKind !== "sway";
}
