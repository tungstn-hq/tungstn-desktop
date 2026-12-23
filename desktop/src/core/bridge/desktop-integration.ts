import type { GlobalShortcutsStatus } from "../types";
import { requireElectronApi } from "../platform/electron-api";
import { invokeCore } from "./common";

export async function getGlobalShortcutsStatus(): Promise<GlobalShortcutsStatus> {
  return invokeCore<GlobalShortcutsStatus>("get_global_shortcuts_status");
}

export async function configureGlobalShortcuts(): Promise<void> {
  await invokeCore<void>("configure_global_shortcuts");
}

export async function resetGlobalShortcuts(): Promise<void> {
  await invokeCore<void>("reset_global_shortcuts");
}

export async function reloadGlobalShortcuts(): Promise<void> {
  await invokeCore<void>("reload_global_shortcuts");
}

export async function recordNativeShortcut(): Promise<string | null> {
  return invokeCore<string | null>("record_native_shortcut");
}

export async function recordGlobalMouseShortcut(): Promise<string | null> {
  return invokeCore<string | null>("record_global_mouse_shortcut");
}

export async function openInputMonitoringSettings(): Promise<void> {
  await requireElectronApi("Input monitoring settings").openInputMonitoringSettings();
}
