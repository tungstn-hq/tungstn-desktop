import type { GlobalShortcutsPortalState } from "@/core/types";

export type SystemShortcutPresentationKey =
  | "settings.shortcuts.system.applyShortcutRequest"
  | "settings.shortcuts.system.backend.desktopPortal"
  | "settings.shortcuts.system.backend.desktopPortalOnDesktop"
  | "settings.shortcuts.system.backend.nativeShortcuts"
  | "settings.shortcuts.system.configure"
  | "settings.shortcuts.system.description.native"
  | "settings.shortcuts.system.description.portal"
  | "settings.shortcuts.system.description.portalHyprland"
  | "settings.shortcuts.system.description.portalSystemApproval"
  | "settings.shortcuts.system.description.portalSystemDialog"
  | "settings.shortcuts.system.openSystemDialog"
  | "settings.shortcuts.system.recordingWarning.native"
  | "settings.shortcuts.system.recordingWarning.portal"
  | "settings.shortcuts.system.recordingWarning.portalHyprland"
  | "settings.shortcuts.system.recordingWarning.portalSystemDialog"
  | "settings.shortcuts.system.recordingWarning.portalSystemDialogUnavailable"
  | "settings.shortcuts.system.status.disabled"
  | "settings.shortcuts.system.status.error"
  | "settings.shortcuts.system.status.needsSetup"
  | "settings.shortcuts.system.status.pendingApply"
  | "settings.shortcuts.system.status.ready"
  | "settings.shortcuts.system.status.unavailable"
  | "settings.shortcuts.system.status.unsupported";

export type SystemShortcutPresentationTranslate = (
  key: SystemShortcutPresentationKey,
  defaultValue: string,
  options?: Record<string, unknown>,
) => string;

export interface SystemShortcutPresentationInput {
  usesWaylandPortalUi: boolean;
  usesDesktopShortcutDialog: boolean;
  usesSystemShortcutApprovalRequest: boolean;
  usesHyprlandShortcutConfig: boolean;
  supportsConfigureUi: boolean;
  systemShortcutPendingApply: boolean;
  supportsNativeShortcutToggle: boolean;
  nativeGlobalShortcutsEnabled: boolean;
  globalStatusState: GlobalShortcutsPortalState;
  desktopLabel: string | null | undefined;
}

export interface SystemShortcutPresentation {
  backendLabel: string;
  description: string;
  recordingWarning: string;
  configureLabel: string;
  statusLabel: string;
}

export function buildSystemShortcutPresentation(
  input: SystemShortcutPresentationInput,
  t: SystemShortcutPresentationTranslate,
): SystemShortcutPresentation {
  return {
    backendLabel: systemShortcutBackendLabel(input, t),
    description: systemShortcutDescription(input, t),
    recordingWarning: systemShortcutRecordingWarning(input, t),
    configureLabel: systemShortcutConfigureLabel(input, t),
    statusLabel: systemShortcutStatusLabel(input, t),
  };
}

function systemShortcutBackendLabel(
  input: SystemShortcutPresentationInput,
  t: SystemShortcutPresentationTranslate,
): string {
  const desktopPortalLabel = t(
    "settings.shortcuts.system.backend.desktopPortal",
    "Desktop portal",
  );
  if (!input.usesWaylandPortalUi) {
    return t(
      "settings.shortcuts.system.backend.nativeShortcuts",
      "Native shortcuts",
    );
  }
  if (!input.desktopLabel) return desktopPortalLabel;
  return t(
    "settings.shortcuts.system.backend.desktopPortalOnDesktop",
    "{{backend}} · {{desktop}}",
    {
      backend: desktopPortalLabel,
      desktop: input.desktopLabel,
    },
  );
}

function systemShortcutDescription(
  input: SystemShortcutPresentationInput,
  t: SystemShortcutPresentationTranslate,
): string {
  if (input.usesDesktopShortcutDialog) {
    return t(
      "settings.shortcuts.system.description.portalSystemDialog",
      "Tungstn registers actions with the desktop portal. {{desktop}} owns the actual keybind assignments.",
      {
        desktop: input.desktopLabel ?? "the desktop",
      },
    );
  }
  if (input.usesSystemShortcutApprovalRequest) {
    return t(
      "settings.shortcuts.system.description.portalSystemApproval",
      "Record desired triggers in Tungstn, then apply them through {{desktop}}.",
      {
        desktop: input.desktopLabel ?? "the desktop",
      },
    );
  }
  if (input.usesHyprlandShortcutConfig) {
    return t(
      "settings.shortcuts.system.description.portalHyprland",
      "Tungstn listens for desktop portal actions. On Hyprland, bind keyboard and mouse triggers in hyprland.lua.",
    );
  }
  if (input.usesWaylandPortalUi) {
    return t(
      "settings.shortcuts.system.description.portal",
      "Desktop portal status and bindings for shortcuts that work while Tungstn is unfocused.",
    );
  }
  return t(
    "settings.shortcuts.system.description.native",
    "Native OS-global shortcuts that work while Tungstn is unfocused.",
  );
}

function systemShortcutRecordingWarning(
  input: SystemShortcutPresentationInput,
  t: SystemShortcutPresentationTranslate,
): string {
  if (input.usesDesktopShortcutDialog && input.supportsConfigureUi) {
    return t(
      "settings.shortcuts.system.recordingWarning.portalSystemDialog",
      "Use {{desktop}}'s shortcut dialog to assign keyboard shortcuts. Mouse buttons may not be supported there.",
      {
        desktop: input.desktopLabel ?? "the desktop",
      },
    );
  }
  if (input.usesSystemShortcutApprovalRequest) {
    return t(
      "settings.shortcuts.system.recordingWarning.portalSystemDialogUnavailable",
      "Record the shortcut here first. {{desktop}} will ask you to approve and save the requested assignments.",
      {
        desktop: input.desktopLabel ?? "The desktop",
      },
    );
  }
  if (input.usesHyprlandShortcutConfig) {
    return t(
      "settings.shortcuts.system.recordingWarning.portalHyprland",
      "For mouse push-to-talk on Hyprland, copy the Lua binds into hyprland.lua so press and release both reach Tungstn.",
    );
  }
  if (input.usesWaylandPortalUi) {
    return t(
      "settings.shortcuts.system.recordingWarning.portal",
      "Compositor-owned shortcuts may not record. Temporarily disable the compositor bind first.",
    );
  }
  return t(
    "settings.shortcuts.system.recordingWarning.native",
    "OS-reserved shortcuts may not register. Hold shortcuts and mouse buttons need a low-level native hook on this platform.",
  );
}

function systemShortcutConfigureLabel(
  input: SystemShortcutPresentationInput,
  t: SystemShortcutPresentationTranslate,
): string {
  if (input.usesDesktopShortcutDialog && input.supportsConfigureUi) {
    return t(
      "settings.shortcuts.system.openSystemDialog",
      "Open system shortcut dialog",
    );
  }
  if (input.usesSystemShortcutApprovalRequest) {
    return t(
      "settings.shortcuts.system.applyShortcutRequest",
      "Apply system shortcut request",
    );
  }
  return t(
    "settings.shortcuts.system.configure",
    "Configure system shortcuts",
  );
}

function systemShortcutStatusLabel(
  input: SystemShortcutPresentationInput,
  t: SystemShortcutPresentationTranslate,
): string {
  if (
    input.supportsNativeShortcutToggle &&
    !input.nativeGlobalShortcutsEnabled
  ) {
    return t("settings.shortcuts.system.status.disabled", "Disabled");
  }
  if (input.systemShortcutPendingApply) {
    return t(
      "settings.shortcuts.system.status.pendingApply",
      "Pending system apply",
    );
  }
  return systemShortcutBaseStatusLabel(input.globalStatusState, t);
}

function systemShortcutBaseStatusLabel(
  state: GlobalShortcutsPortalState,
  t: SystemShortcutPresentationTranslate,
): string {
  switch (state) {
    case "Unavailable":
      return t(
        "settings.shortcuts.system.status.unavailable",
        "Unavailable",
      );
    case "Unsupported":
      return t(
        "settings.shortcuts.system.status.unsupported",
        "Unsupported",
      );
    case "Ready":
      return t("settings.shortcuts.system.status.ready", "Ready");
    case "NeedsSetup":
      return t("settings.shortcuts.system.status.needsSetup", "Needs setup");
    case "Error":
      return t("settings.shortcuts.system.status.error", "Error");
  }
}
