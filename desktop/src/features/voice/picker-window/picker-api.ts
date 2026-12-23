export interface PickerVideoCard {
  key: string;
  kind: "screen" | "window";
  title: string;
  subtitle: string | null;
  isPrimary: boolean;
  resolutionLabel: string | null;
  frequency: number | null;
  thumbnailDataUrl: string | null;
  appIconDataUrl: string | null;
  hasMatchedAudio: boolean;
  matchedAudioKey: string | null;
  hasMultipleMatchedAudio: boolean;
  isLive: boolean;
}

export interface PickerAudioOption {
  key: string;
  kind: "system" | "application";
  label: string;
  detail: string | null;
  available: boolean;
  unavailableReason: string | null;
  appIconDataUrl: string | null;
  pid: number | null;
  matchedWindowKeys: string[];
}

export interface PickerStatusMessage {
  variant: "info" | "warning" | "error";
  message: string;
  action?: "view-screens" | null;
}

export interface PickerThemePayload {
  polarity: "dark" | "light";
  accentColor: string | null;
  inForcedColorsMode: boolean;
  prefersReducedTransparency: boolean;
  useAcrylic: boolean;
  colorOverrides: Record<string, string>;
}

export interface PickerStatePayload {
  mode: "start" | "switch";
  phase: "loading" | "ready" | "starting";
  qualitySummary: string;
  activeSourceKey: string | null;
  videoCards: PickerVideoCard[];
  audioOptions: PickerAudioOption[];
  audioSupported: boolean;
  audioUnavailableReason: string | null;
  hasLoadedVideo: boolean;
  hasLoadedPreviews?: boolean;
  hasLoadedAudio: boolean;
  capabilitiesUnavailableReason: string | null;
  status: PickerStatusMessage | null;
  suggestedAudioKey: string | null;
  suggestedAudioNonce: number;
  graceRemainingMs: number;
  theme: PickerThemePayload;
}

export interface PickerStrings {
  titleStart: string;
  titleSwitch: string;
  refreshTooltip: string;
  closeTooltip: string;
  tabAll: string;
  tabScreens: string;
  tabWindows: string;
  searchPlaceholder: string;
  sectionScreens: string;
  sectionWindows: string;
  missingWindow: string;
  missingWindowHelp: string;
  primaryBadge: string;
  liveBadge: string;
  matchedBadge: string;
  audioGroupApps: string;
  videoOnly: string;
  systemAudio: string;
  systemAudioDetail: string;
  includeSystemAudio: string;
  noSoundDetected: string;
  soundDetectedInclude: string;
  audioUnavailableDefault: string;
  audioLabel: string;
  muteAudioTooltip: string;
  unmuteAudioTooltip: string;
  stopSharing: string;
  cancel: string;
  shareAction: string;
  switchAction: string;
  starting: string;
  emptySources: string;
  emptySearch: string;
  viewScreensAction: string;
  newWindowsSingle: string;
  newWindowsMany: string;
}

export interface PickerInitPayload {
  state: PickerStatePayload;
  strings: Partial<PickerStrings>;
}

export interface PickerConfirmPayload {
  videoKey: string;
  audioKey: string;
}

export interface PickerAPI {
  ready(): Promise<PickerInitPayload>;
  onState(callback: (state: PickerStatePayload) => void): () => void;
  refresh(): Promise<void>;
  refreshAudio(): Promise<void>;
  confirm(payload: PickerConfirmPayload): Promise<void>;
  cancel(): Promise<void>;
  stopSharing(): Promise<void>;
}

export type PickerFilter = "all" | "screens" | "windows";

export interface AudioMenuEntry {
  key: string;
  label: string;
  detail: string | null;
  icon: string | null;
  isMatched: boolean;
  group: "base" | "apps";
}

export const DEFAULT_PICKER_STRINGS: PickerStrings = {
  titleStart: "Share screen",
  titleSwitch: "Switch screen share",
  refreshTooltip: "Refresh sources",
  closeTooltip: "Close",
  tabAll: "All",
  tabScreens: "Screens",
  tabWindows: "Windows",
  searchPlaceholder: "Filter windows...",
  sectionScreens: "Screens",
  sectionWindows: "Windows",
  missingWindow: "Missing a window?",
  missingWindowHelp:
    "Minimized windows and exclusive fullscreen games cannot be captured by Windows. Restore the window or switch the game to Borderless Windowed mode, then refresh.",
  primaryBadge: "Primary",
  liveBadge: "Live",
  matchedBadge: "Matched",
  audioGroupApps: "Applications",
  videoOnly: "Video only",
  systemAudio: "System audio",
  systemAudioDetail: "Excludes call",
  includeSystemAudio: "Include system audio",
  noSoundDetected: "No sound detected \u00B7 Use system audio",
  soundDetectedInclude: "Sound detected \u00B7 Include",
  audioUnavailableDefault: "System & app audio require Windows 11 or Windows 10 build 20348+.",
  audioLabel: "Audio",
  muteAudioTooltip: "Mute share audio (M)",
  unmuteAudioTooltip: "Include share audio (M)",
  stopSharing: "Stop screen share",
  cancel: "Cancel",
  shareAction: "Share screen",
  switchAction: "Switch stream",
  starting: "Starting...",
  emptySources: "No screens or windows are available to share.",
  emptySearch: "No windows match your filter.",
  viewScreensAction: "View screens",
  newWindowsSingle: "1 new window found \u2193",
  newWindowsMany: "{{count}} new windows found \u2193",
};

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const ALLOWED_THEME_TOKENS = new Set([
  "--app-color-primary",
  "--app-color-background",
  "--app-color-card",
  "--app-color-sidebar",
  "--app-color-border",
  "--app-color-destructive",
  "--app-color-success",
  "--app-color-warning",
]);

export function getPickerApi(): PickerAPI | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as { pickerAPI?: PickerAPI }).pickerAPI;
  return candidate ?? null;
}

export function applyPickerTheme(theme: PickerThemePayload | null | undefined): void {
  if (!theme || typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = theme.polarity === "light" ? "light" : "dark";
  for (const token of ALLOWED_THEME_TOKENS) {
    root.style.removeProperty(token);
  }
  if (!theme.inForcedColorsMode && theme.colorOverrides && typeof theme.colorOverrides === "object") {
    for (const [token, value] of Object.entries(theme.colorOverrides)) {
      if (ALLOWED_THEME_TOKENS.has(token) && typeof value === "string" && HEX_COLOR_RE.test(value)) {
        root.style.setProperty(token, value);
      }
    }
  }
}

export function buildAudioMenuEntries(
  state: PickerStatePayload | null,
  selectedCard: PickerVideoCard | null,
  strings: PickerStrings,
): AudioMenuEntry[] {
  const matchedKey = selectedCard && selectedCard.kind === "window"
    ? selectedCard.matchedAudioKey
    : null;
  const entries: AudioMenuEntry[] = [
    {
      key: "none",
      label: strings.videoOnly,
      detail: null,
      icon: null,
      isMatched: false,
      group: "base",
    },
  ];

  if (!state || !state.audioSupported) {
    return entries;
  }

  const systemOption = state.audioOptions.find((opt) => opt.key === "system" && opt.available);
  if (systemOption) {
    entries.push({
      key: "system",
      label: strings.systemAudio,
      detail: strings.systemAudioDetail,
      icon: null,
      isMatched: false,
      group: "base",
    });
  }

  const apps = state.audioOptions
    .filter((opt) => opt.kind === "application" && opt.available)
    .slice()
    .sort((a, b) => {
      const aMatched = a.key === matchedKey ? 0 : 1;
      const bMatched = b.key === matchedKey ? 0 : 1;
      if (aMatched !== bMatched) return aMatched - bMatched;
      return a.label.localeCompare(b.label);
    });

  for (const app of apps) {
    entries.push({
      key: app.key,
      label: app.label,
      detail: app.detail,
      icon: app.appIconDataUrl,
      isMatched: app.key === matchedKey,
      group: "apps",
    });
  }

  return entries;
}
