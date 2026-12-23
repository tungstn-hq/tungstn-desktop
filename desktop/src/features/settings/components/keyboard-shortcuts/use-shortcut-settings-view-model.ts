import { useMemo } from "react";
import {
  commandIds,
  soundboardGlobalShortcutCommandIds,
  type CommandId,
} from "@/core/commands/ids";
import { getCommand, getRegisteredCommands } from "@/core/commands/registry";
import type { AppCommand } from "@/core/commands/types";
import {
  resolveFocusedShortcuts,
  getDefaultShortcuts,
  orderShortcutBindings,
  type CustomShortcutMap,
} from "@/core/shortcuts/keymap";
import type { ShortcutBinding } from "@/core/shortcuts/types";
import type { GlobalShortcutsStatus } from "@/core/types";
import { buildHyprlandConfig } from "@/features/settings/model/hyprland-config";
import type { DraftKeyboardShortcutRow } from "@/features/settings/model/keyboard-shortcut-settings";
import {
  defaultSystemShortcutSettings,
  systemShortcutIsActive,
  type DraftSystemShortcutRow,
  type SystemShortcutSetting,
} from "@/features/settings/model/system-shortcut-settings";
import {
  linuxSystemShortcutUiCapabilities,
  type LinuxDesktopEnvironment,
} from "@/features/settings/model/system-shortcut-platform";
import {
  buildSystemShortcutPresentation,
  type SystemShortcutPresentation,
} from "@/features/settings/model/system-shortcut-presentation";
import { useTranslation } from "react-i18next";
import type { KeyboardShortcutRowsModel } from "./keyboard-shortcut-row-model";
import type {
  SystemShortcutRowsCapabilities,
  SystemShortcutRowsModel,
} from "./system-shortcut-row-model";

interface UseShortcutSettingsViewModelOptions {
  customShortcuts: CustomShortcutMap;
  systemShortcutSettings: SystemShortcutSetting[];
  draftKeyboardShortcuts: DraftKeyboardShortcutRow[];
  keyboardShortcutOrder: CommandId[];
  draftSystemShortcuts: DraftSystemShortcutRow[];
  globalStatus: GlobalShortcutsStatus;
  usesWaylandPortalUi: boolean;
  usesMacInputMonitoringUi: boolean;
  configureBusy: boolean;
  systemShortcutsPreferenceLoading: boolean;
  systemShortcutsLocked: boolean;
  supportsNativeShortcutToggle: boolean;
  nativeGlobalShortcutsEnabled: boolean;
}

interface ShortcutSettingsViewModel {
  effectiveKeyboardShortcuts: ShortcutBinding[];
  keyboardRowsModel: KeyboardShortcutRowsModel;
  keyboardCanAddDraft: boolean;
  systemRowsModel: SystemShortcutRowsModel;
  systemRowsCapabilities: SystemShortcutRowsCapabilities;
  systemCanAddDraft: boolean;
  linuxDesktopEnvironment: LinuxDesktopEnvironment | null;
  usesDesktopShortcutDialog: boolean;
  showSystemShortcutRequestButton: boolean;
  systemShortcutPendingApply: boolean;
  showResetSystemShortcutAssignmentsButton: boolean;
  systemShortcutRequestDisabled: boolean;
  systemShortcutPresentation: SystemShortcutPresentation;
  systemShortcutBackendReady: boolean;
  showInputMonitoringSettingsButton: boolean;
  showHyprlandConfigHelpers: boolean;
  hasHyprlandLuaGlobalConfig: boolean;
  hasHyprlandGlobalConfig: boolean;
  hyprlandLuaGlobalConfig: string;
  hyprlandGlobalConfig: string;
}

export function useShortcutSettingsViewModel({
  customShortcuts,
  systemShortcutSettings,
  draftKeyboardShortcuts,
  keyboardShortcutOrder,
  draftSystemShortcuts,
  globalStatus,
  usesWaylandPortalUi,
  usesMacInputMonitoringUi,
  configureBusy,
  systemShortcutsPreferenceLoading,
  systemShortcutsLocked,
  supportsNativeShortcutToggle,
  nativeGlobalShortcutsEnabled,
}: UseShortcutSettingsViewModelOptions): ShortcutSettingsViewModel {
  const { t } = useTranslation();

  return useMemo(() => {
    const effectiveKeyboardShortcuts = orderShortcutBindings(
      resolveFocusedShortcuts(customShortcuts, systemShortcutSettings),
      keyboardShortcutOrder,
    );
    const keyboardEntries = effectiveKeyboardShortcuts
      .map((binding) => {
        const command = getCommand(binding.command);
        const defaultBinding = getDefaultShortcuts().find(
          (entry) => entry.command === binding.command,
        );
        if (!command) return null;
        return { binding, command, defaultBinding };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    const configuredKeyboardCommandIds = new Set(
      keyboardEntries.map((entry) => entry.binding.command),
    );
    const draftKeyboardCommandIds = new Set(
      draftKeyboardShortcuts
        .map((draft) => draft.commandId)
        .filter((commandId): commandId is CommandId => commandId !== null),
    );

    const systemShortcutStatusById = new Map(
      globalStatus.shortcuts.map((shortcut) => [shortcut.commandId, shortcut]),
    );
    const systemShortcutEntries = systemShortcutSettings
      .map((setting) => {
        const command = getCommand(setting.commandId);
        if (!command) return null;
        return {
          setting,
          command,
          status: systemShortcutStatusById.get(setting.commandId),
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    const configuredSystemCommandIds = new Set(
      systemShortcutSettings.map((setting) => setting.commandId),
    );
    const globalShortcutCandidateIds = new Set(
      [
        ...defaultSystemShortcutSettings.map((setting) => setting.commandId),
        ...soundboardGlobalShortcutCommandIds,
        ...getDefaultShortcuts()
          .filter((binding) => binding.scope === "global" && binding.command !== commandIds.showKeyboardShortcuts)
          .map((binding) => binding.command),
        ...systemShortcutSettings.map((setting) => setting.commandId),
      ],
    );
    const systemActionCommands = getRegisteredCommands()
      .filter(
        (command) =>
          !command.hidden &&
          (globalShortcutCandidateIds.has(command.id) ||
            command.shortcutBehavior === "hold"),
      )
      .sort(compareCommands);
    const addableSystemCommands = systemActionCommands.filter(
      (command) => !configuredSystemCommandIds.has(command.id),
    );
    const activeSystemShortcutCommandIds = new Set(systemShortcutSettings.filter(systemShortcutIsActive).map(setting => setting.commandId));
    const keyboardActionCommands = getRegisteredCommands()
      .filter(
        (command) =>
          !command.hidden &&
          command.shortcutBehavior !== "hold" &&
          !activeSystemShortcutCommandIds.has(command.id),
      )
      .sort(compareCommands);
    const addableKeyboardCommands = keyboardActionCommands.filter(
      (command) =>
        !configuredKeyboardCommandIds.has(command.id) &&
        !draftKeyboardCommandIds.has(command.id),
    );
    const hyprlandLuaGlobalConfig = buildHyprlandConfig(
      systemShortcutSettings,
      "lua",
    );
    const hyprlandGlobalConfig = buildHyprlandConfig(
      systemShortcutSettings,
      "hyprlang",
    );
    const hasPortalShortcuts = systemShortcutSettings.some(
      (setting) => setting.enabled,
    );
    const supportsConfigureUi =
      usesWaylandPortalUi && globalStatus.canConfigure;
    const linuxShortcutUi = linuxSystemShortcutUiCapabilities(
      usesWaylandPortalUi ? (globalStatus.desktopEnvironment ?? null) : null,
      supportsConfigureUi,
    );
    const {
      desktopEnvironment: linuxDesktopEnvironment,
      usesDesktopShortcutDialog,
      usesSystemShortcutApprovalRequest,
      usesHyprlandShortcutConfig,
      showHyprlandConfigHelpers,
      showSystemShortcutRequestButton,
    } = linuxShortcutUi;
    const systemShortcutPendingApply =
      (usesDesktopShortcutDialog || usesSystemShortcutApprovalRequest) &&
      (globalStatus.pendingApply ?? false);
    const showResetSystemShortcutAssignmentsButton =
      usesSystemShortcutApprovalRequest &&
      (globalStatus.pendingApply ||
        hasPortalShortcuts ||
        globalStatus.shortcuts.some((shortcut) => shortcut.bound));
    const hasSystemShortcutRequestTriggers = systemShortcutSettings.some(
      (setting) =>
        setting.enabled &&
        typeof setting.preferredTrigger === "string" &&
        setting.preferredTrigger.trim().length > 0,
    );
    const systemShortcutRequestDisabled =
      configureBusy ||
      systemShortcutsPreferenceLoading ||
      systemShortcutsLocked ||
      (usesSystemShortcutApprovalRequest &&
        (!globalStatus.pendingApply || !hasSystemShortcutRequestTriggers));
    const systemShortcutPresentation = buildSystemShortcutPresentation(
      {
        usesWaylandPortalUi,
        usesDesktopShortcutDialog,
        usesSystemShortcutApprovalRequest,
        usesHyprlandShortcutConfig,
        supportsConfigureUi,
        systemShortcutPendingApply,
        supportsNativeShortcutToggle,
        nativeGlobalShortcutsEnabled,
        globalStatusState: globalStatus.state,
        desktopLabel: linuxDesktopEnvironment?.label,
      },
      (key, defaultValue, options) =>
        String(options ? t(key, defaultValue, options) : t(key, defaultValue)),
    );
    const systemShortcutBackendReady =
      globalStatus.state === "Ready" &&
      (!supportsNativeShortcutToggle || nativeGlobalShortcutsEnabled);
    const inputMonitoringRequired =
      globalStatus.message?.toLowerCase().includes("input monitoring") ===
        true ||
      globalStatus.shortcuts.some(
        (shortcut) =>
          shortcut.unsupportedReason
            ?.toLowerCase()
            .includes("input monitoring") === true,
      );

    return {
      effectiveKeyboardShortcuts,
      keyboardRowsModel: {
        entries: keyboardEntries,
        draftRows: draftKeyboardShortcuts,
        customShortcuts,
        keyboardActionCommands,
        configuredCommandIds: configuredKeyboardCommandIds,
        draftCommandIds: draftKeyboardCommandIds,
      },
      keyboardCanAddDraft: addableKeyboardCommands.length > 0,
      systemRowsModel: {
        entries: systemShortcutEntries,
        draftRows: draftSystemShortcuts,
        systemActionCommands,
        configuredCommandIds: configuredSystemCommandIds,
      },
      systemRowsCapabilities: {
        usesWaylandPortalUi,
        linuxDesktopKind: linuxDesktopEnvironment?.kind,
        usesDesktopShortcutDialog,
        usesSystemShortcutApprovalRequest,
        systemShortcutPendingApply,
      },
      systemCanAddDraft: addableSystemCommands.length > 0,
      linuxDesktopEnvironment,
      usesDesktopShortcutDialog,
      showSystemShortcutRequestButton,
      systemShortcutPendingApply,
      showResetSystemShortcutAssignmentsButton,
      systemShortcutRequestDisabled,
      systemShortcutPresentation,
      systemShortcutBackendReady,
      showInputMonitoringSettingsButton:
        usesMacInputMonitoringUi &&
        nativeGlobalShortcutsEnabled &&
        inputMonitoringRequired,
      showHyprlandConfigHelpers:
        hasPortalShortcuts && showHyprlandConfigHelpers,
      hasHyprlandLuaGlobalConfig:
        hyprlandLuaGlobalConfig.trim().length > 0,
      hasHyprlandGlobalConfig:
        hyprlandGlobalConfig.trim().length > 0,
      hyprlandLuaGlobalConfig,
      hyprlandGlobalConfig,
    };
  }, [
    configureBusy,
    customShortcuts,
    draftKeyboardShortcuts,
    keyboardShortcutOrder,
    draftSystemShortcuts,
    globalStatus,
    nativeGlobalShortcutsEnabled,
    supportsNativeShortcutToggle,
    systemShortcutSettings,
    systemShortcutsLocked,
    systemShortcutsPreferenceLoading,
    t,
    usesMacInputMonitoringUi,
    usesWaylandPortalUi,
  ]);
}

function compareCommands(a: AppCommand, b: AppCommand): number {
  const domain = a.domain.localeCompare(b.domain);
  if (domain !== 0) return domain;
  return a.title.localeCompare(b.title);
}
