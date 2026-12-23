import { captureShortcutFocus } from "./shortcut-focus";
import { create } from "zustand";
import type { RoomSummary, SpaceSummary } from "@/core/types";
import type { SettingsSectionId } from "@/features/settings";

const SETTINGS_TRANSITION_MS = 200;

interface AccountSettingsRoute {
  readonly kind: "account";
  readonly initialSectionId: SettingsSectionId | null;
  readonly initialTargetId: string | null;
}

interface RoomSettingsRoute {
  readonly kind: "room";
  readonly clientId: RoomSummary["client_id"];
  readonly roomId: RoomSummary["room_id"];
}

interface SpaceSettingsRoute {
  readonly kind: "space";
  readonly clientId: SpaceSummary["client_id"];
  readonly spaceId: SpaceSummary["space_id"];
}

export type SettingsOverlayRoute =
  | AccountSettingsRoute
  | RoomSettingsRoute
  | SpaceSettingsRoute;

export interface SettingsOverlayState {
  readonly settingsOverlayStack: readonly SettingsOverlayRoute[];
  readonly settingsOverlayClosing: boolean;
}

export function activeSettingsOverlayRoute(
  state: SettingsOverlayState,
): SettingsOverlayRoute | null {
  return state.settingsOverlayStack.at(-1) ?? null;
}

export function hasSettingsOverlay(state: SettingsOverlayState): boolean {
  return activeSettingsOverlayRoute(state) !== null;
}

export function canCloseSettingsOverlay(state: SettingsOverlayState): boolean {
  return hasSettingsOverlay(state) && !state.settingsOverlayClosing;
}

interface ShellState extends SettingsOverlayState {
  readonly commandPaletteOpen: boolean;
  readonly shortcutOverviewOpen: boolean;
  readonly paletteReturnFocus: (() => void) | null;
  readonly overviewReturnFocus: (() => void) | null;
  openShortcutOverview: () => void;
  closeShortcutOverview: () => void;
  closeCommandPalette: () => void;
  toggleCommandPalette: () => void;
  openSettings: (initialSectionId?: SettingsSectionId, initialTargetId?: string) => void;
  openRoomSettings: (
    clientId: RoomSummary["client_id"],
    roomId: RoomSummary["room_id"],
  ) => void;
  openSpaceSettings: (
    clientId: SpaceSummary["client_id"],
    spaceId: SpaceSummary["space_id"],
  ) => void;
  closeSettings: () => void;
}

let closeSettingsTimer: number | null = null;

function cancelSettingsCloseTimer(): void {
  if (closeSettingsTimer === null) return;
  globalThis.clearTimeout(closeSettingsTimer);
  closeSettingsTimer = null;
}

export const useShellStore = create<ShellState>((set) => ({
  commandPaletteOpen: false,
  shortcutOverviewOpen: false,
  paletteReturnFocus: null,
  overviewReturnFocus: null,
  settingsOverlayStack: [],
  settingsOverlayClosing: false,

  openShortcutOverview: () => {
    set(state => ({
      commandPaletteOpen: false,
      paletteReturnFocus: null,
      shortcutOverviewOpen: true,
      overviewReturnFocus: state.commandPaletteOpen ? state.paletteReturnFocus : captureShortcutFocus(),
    }));
  },

  closeShortcutOverview: () => set({ shortcutOverviewOpen: false, overviewReturnFocus: null }),

  closeCommandPalette: () => {
    set({ commandPaletteOpen: false, paletteReturnFocus: null });
  },

  toggleCommandPalette: () => {
    set(state => state.commandPaletteOpen
      ? { commandPaletteOpen: false, paletteReturnFocus: null }
      : { commandPaletteOpen: true, paletteReturnFocus: captureShortcutFocus() });
  },

  openSettings: (initialSectionId, initialTargetId) => {
    cancelSettingsCloseTimer();
    const route: AccountSettingsRoute = {
      kind: "account",
      initialSectionId: initialSectionId ?? null,
      initialTargetId: initialTargetId ?? null,
    };
    set((state) => {
      const topRoute = activeSettingsOverlayRoute(state);
      const settingsOverlayStack = topRoute?.kind === "account"
        ? [...state.settingsOverlayStack.slice(0, -1), route]
        : [...state.settingsOverlayStack, route];
      return {
        settingsOverlayStack,
        settingsOverlayClosing: false,
      };
    });
  },

  openRoomSettings: (clientId, roomId) => {
    cancelSettingsCloseTimer();
    set({
      settingsOverlayStack: [{ kind: "room", clientId, roomId }],
      settingsOverlayClosing: false,
    });
  },

  openSpaceSettings: (clientId, spaceId) => {
    cancelSettingsCloseTimer();
    set({
      settingsOverlayStack: [{ kind: "space", clientId, spaceId }],
      settingsOverlayClosing: false,
    });
  },

  closeSettings: () => {
    let shouldClose = false;
    set((state) => {
      if (!canCloseSettingsOverlay(state)) return state;
      shouldClose = true;
      return { settingsOverlayClosing: true };
    });
    if (!shouldClose) return;

    cancelSettingsCloseTimer();
    closeSettingsTimer = globalThis.setTimeout(() => {
      closeSettingsTimer = null;
      set((state) => ({
        settingsOverlayStack: state.settingsOverlayStack.slice(0, -1),
        settingsOverlayClosing: false,
      }));
    }, SETTINGS_TRANSITION_MS);
  },
}));
