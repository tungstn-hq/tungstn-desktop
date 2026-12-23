import type { DesktopCapturerSource } from "electron";
import { nativeI18n } from "./native-i18n";
import type { NativeScreenAudioCandidate, SystemThemeSnapshot } from "./preload-api";
import type { InitialWindowAppearance } from "./transparent-material-policy";
import {
  matchWindowsPreviewDisplay,
  matchWindowsSourcePreview,
  type WindowsPreviewDisplay,
  type WindowsSource,
} from "./windows-screen-share-sources";

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const WINDOWS_DISPLAY_DEVICE_RE = /^\\\\\.\\DISPLAY\d+$/i;
const PID_LABEL_RE = /^(.*?)\s*\(PID\s+([1-9]\d*)\)\s*$/i;

const EXTERNAL_THEME_COLOR_TOKENS = [
  "primary",
  "background",
  "card",
  "sidebar",
  "border",
  "destructive",
  "success",
  "warning",
] as const;

export interface PickerCapabilitiesLike {
  capture_available: boolean;
  publishable_hardware_codecs: readonly string[];
  publishable_software_codecs: readonly string[];
  unavailable_reason: string | null;
}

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
  hasLoadedPreviews: boolean;
  hasLoadedAudio: boolean;
  capabilitiesUnavailableReason: string | null;
  status: PickerStatusMessage | null;
  suggestedAudioKey: string | null;
  suggestedAudioNonce: number;
  graceRemainingMs: number;
  theme: PickerThemePayload;
}

export interface PickerInitPayload {
  state: PickerStatePayload;
  strings: Record<string, string>;
}

export interface ResolvedVideoEntry {
  key: string;
  entry: WindowsSource;
  source: WindowsSource["source"];
  title: string;
  thumbnailDataUrl: string | null;
  appIconDataUrl: string | null;
  subtitle: string | null;
  isPrimary: boolean;
  resolutionLabel: string | null;
  frequency: number | null;
}

export interface ResolvedAudioEntry {
  key: string;
  workerCandidateId: string;
  kind: "system" | "application";
  rawLabel: string;
  exeStem: string;
  cleanName: string;
  pid: number | null;
  available: boolean;
  detail: string | null;
  unavailableReason: string | null;
}

export interface StartScreenShareRequest {
  sessionId: string;
  config: Record<string, unknown>;
  [key: string]: unknown;
}

export function normalizeDisplayFrequency(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.round(value);
}

function cleanExecutableDisplayName(rawStem: string): string {
  const withoutExe = rawStem.trim().replace(/\.exe$/i, "").replace(/\s+/g, " ").trim();
  if (!withoutExe) return "Application";
  if (withoutExe === withoutExe.toLowerCase() && /^[a-z]/.test(withoutExe)) {
    return withoutExe.charAt(0).toUpperCase() + withoutExe.slice(1);
  }
  return withoutExe;
}

export function parseWindowsAudioLabel(label: string): {
  exeStem: string;
  pid: number | null;
  cleanName: string;
} {
  const trimmed = label.trim();
  const match = PID_LABEL_RE.exec(trimmed);
  if (match) {
    const exeStem = (match[1] ?? "").trim();
    const parsedPid = Number.parseInt(match[2] ?? "", 10);
    const pid = Number.isInteger(parsedPid) && parsedPid > 0 && parsedPid <= 0xffff_ffff
      ? parsedPid
      : null;
    return {
      exeStem,
      pid,
      cleanName: cleanExecutableDisplayName(exeStem),
    };
  }
  return {
    exeStem: trimmed,
    pid: null,
    cleanName: cleanExecutableDisplayName(trimmed),
  };
}

export function videoSourceKey(source: WindowsSource["source"]): string {
  if (source.kind === "windows_display") {
    return `display:${source.monitor}:${source.device_name_hash}`;
  }
  return `window:${source.window}:${source.owner_pid}:${source.process_started}`;
}

export function formatResolutionLabel(width: number, height: number): string | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null;
  }
  const w = Math.round(width);
  const h = Math.round(height);
  if (w === 7680 && h === 4320) return "8K";
  if (w === 3840 && h === 2160) return "4K";
  if (w === 2560 && h === 1440) return "1440p";
  if (w === 1920 && h === 1080) return "1080p";
  if (w === 1280 && h === 720) return "720p";
  return `${w}\u00D7${h}`;
}

export function formatQualitySummary(config: unknown): string {
  const cfg = typeof config === "object" && config !== null
    ? config as Record<string, unknown>
    : {};
  const maxWidth = typeof cfg.max_width === "number" ? cfg.max_width : 16_384;
  const maxHeight = typeof cfg.max_height === "number" ? cfg.max_height : 16_384;
  const maxFps = typeof cfg.max_fps === "number" && Number.isFinite(cfg.max_fps) && cfg.max_fps > 0
    ? Math.round(cfg.max_fps)
    : 60;

  let resolutionText: string;
  if (!Number.isFinite(maxWidth) || !Number.isFinite(maxHeight) || maxWidth >= 16_384 || maxHeight >= 16_384) {
    resolutionText = "Source";
  } else if (Math.round(maxHeight) === 2160) {
    resolutionText = "4K";
  } else {
    resolutionText = `${Math.round(maxHeight)}p`;
  }
  return `${resolutionText} \u00B7 ${maxFps} fps`;
}

export function matchWindowAudioCandidate(
  windowEntry: WindowsSource,
  audioEntries: readonly ResolvedAudioEntry[],
): { matchedAudioKey: string | null; hasMultipleMatchedAudio: boolean } {
  if (windowEntry.source.kind !== "windows_window") {
    return { matchedAudioKey: null, hasMultipleMatchedAudio: false };
  }
  const ownerPid = windowEntry.source.owner_pid;
  const descendants = new Set(windowEntry.descendant_pids ?? []);
  const tier1: ResolvedAudioEntry[] = [];
  const tier2: ResolvedAudioEntry[] = [];
  for (const audio of audioEntries) {
    if (!audio.available || audio.kind !== "application" || audio.pid === null) continue;
    if (audio.pid === ownerPid) {
      tier1.push(audio);
    } else if (descendants.has(audio.pid)) {
      tier2.push(audio);
    }
  }
  const matched = [...tier1, ...tier2];
  return {
    matchedAudioKey: matched[0]?.key ?? null,
    hasMultipleMatchedAudio: matched.length > 1,
  };
}

export function buildAudioCatalogFromRawCandidates(
  rawCandidates: unknown,
): {
  audioCatalog: Map<string, ResolvedAudioEntry>;
  audioSupported: boolean;
  audioUnavailableReason: string | null;
} {
  if (!Array.isArray(rawCandidates)) {
    throw new Error("Invalid native audio inventory");
  }
  const audioCatalog = new Map<string, ResolvedAudioEntry>();
  let audioSupported = true;
  let audioUnavailableReason: string | null = null;

  for (const raw of rawCandidates) {
    if (
      typeof raw !== "object"
      || raw === null
      || typeof (raw as NativeScreenAudioCandidate).id !== "string"
      || typeof (raw as NativeScreenAudioCandidate).available !== "boolean"
      || typeof (raw as NativeScreenAudioCandidate).label !== "string"
    ) {
      throw new Error("Invalid native audio source");
    }
    const candidate = raw as NativeScreenAudioCandidate;
    if (candidate.kind === "system_output") {
      if (!candidate.available) {
        audioSupported = false;
        audioUnavailableReason = candidate.unavailable_reason
          ?? "System & app audio require Windows 11 or Windows 10 build 20348+.";
      }
      audioCatalog.set("system", {
        key: "system",
        workerCandidateId: candidate.id,
        kind: "system",
        rawLabel: candidate.label,
        exeStem: "",
        cleanName: "System audio",
        pid: null,
        available: candidate.available,
        detail: "Excludes call",
        unavailableReason: candidate.unavailable_reason ?? null,
      });
      continue;
    }

    if (candidate.kind === "application") {
      const parsed = parseWindowsAudioLabel(candidate.label);
      const key = parsed.pid !== null
        ? `pid:${parsed.pid}:${parsed.exeStem.toLowerCase()}`
        : `label:${candidate.label}`;
      audioCatalog.set(key, {
        key,
        workerCandidateId: candidate.id,
        kind: "application",
        rawLabel: candidate.label,
        exeStem: parsed.exeStem,
        cleanName: parsed.cleanName,
        pid: parsed.pid,
        available: candidate.available,
        detail: candidate.detail ?? null,
        unavailableReason: candidate.unavailable_reason ?? null,
      });
    }
  }

  return { audioCatalog, audioSupported, audioUnavailableReason };
}

export function buildWindowsPickerCards(input: {
  sources: readonly WindowsSource[];
  previews: readonly DesktopCapturerSource[];
  displays: readonly WindowsPreviewDisplay[];
  audioEntries: readonly ResolvedAudioEntry[];
  activeSourceKey: string | null;
  displayLabel?: (index: number) => string;
}): {
  videoCards: PickerVideoCard[];
  videoCatalog: Map<string, ResolvedVideoEntry>;
  audioOptions: PickerAudioOption[];
} {
  const displayLabel = input.displayLabel ?? ((index: number) => `Display ${index}`);
  const displayItems: {
    entry: WindowsSource;
    key: string;
    matchedDisplay: WindowsPreviewDisplay | undefined;
    preview: DesktopCapturerSource | undefined;
    sortX: number;
    sortY: number;
    isPrimary: boolean;
  }[] = [];
  const windowItems: {
    entry: WindowsSource;
    key: string;
    preview: DesktopCapturerSource | undefined;
  }[] = [];

  for (const entry of input.sources) {
    const key = videoSourceKey(entry.source);
    if (entry.source.kind === "windows_display") {
      const matchedDisplay = matchWindowsPreviewDisplay(entry, input.displays);
      const preview = matchWindowsSourcePreview(entry, input.previews, input.displays);
      displayItems.push({
        entry,
        key,
        matchedDisplay,
        preview,
        sortX: entry.display_bounds?.x ?? matchedDisplay?.bounds.x ?? 0,
        sortY: entry.display_bounds?.y ?? matchedDisplay?.bounds.y ?? 0,
        isPrimary: matchedDisplay?.isPrimary ?? false,
      });
    } else {
      const preview = matchWindowsSourcePreview(entry, input.previews, input.displays);
      windowItems.push({ entry, key, preview });
    }
  }

  displayItems.sort((a, b) => {
    if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
    if (a.sortX !== b.sortX) return a.sortX - b.sortX;
    return a.sortY - b.sortY;
  });

  const videoCatalog = new Map<string, ResolvedVideoEntry>();
  const videoCards: PickerVideoCard[] = [];

  displayItems.forEach((item, index) => {
    const rawSubtitle = item.matchedDisplay?.label?.trim() ?? "";
    const subtitle = rawSubtitle && !WINDOWS_DISPLAY_DEVICE_RE.test(rawSubtitle)
      ? rawSubtitle
      : null;
    const width = item.entry.display_bounds?.width ?? item.matchedDisplay?.bounds.width ?? 0;
    const height = item.entry.display_bounds?.height ?? item.matchedDisplay?.bounds.height ?? 0;
    const resolutionLabel = formatResolutionLabel(width, height);
    const frequency = item.matchedDisplay?.frequency ?? null;
    const thumbnailDataUrl = item.preview && !item.preview.thumbnail.isEmpty()
      ? item.preview.thumbnail.toDataURL()
      : null;
    const title = displayLabel(index + 1);

    videoCatalog.set(item.key, {
      key: item.key,
      entry: item.entry,
      source: item.entry.source,
      title,
      thumbnailDataUrl,
      appIconDataUrl: null,
      subtitle,
      isPrimary: item.isPrimary,
      resolutionLabel,
      frequency,
    });
    videoCards.push({
      key: item.key,
      kind: "screen",
      title,
      subtitle,
      isPrimary: item.isPrimary,
      resolutionLabel,
      frequency,
      thumbnailDataUrl,
      appIconDataUrl: null,
      hasMatchedAudio: false,
      matchedAudioKey: null,
      hasMultipleMatchedAudio: false,
      isLive: item.key === input.activeSourceKey,
    });
  });

  for (const item of windowItems) {
    const title = item.entry.name.trim() || item.preview?.name?.trim() || "Window";
    const thumbnailDataUrl = item.preview && !item.preview.thumbnail.isEmpty()
      ? item.preview.thumbnail.toDataURL()
      : null;
    const appIconDataUrl = item.preview?.appIcon && !item.preview.appIcon.isEmpty()
      ? item.preview.appIcon.toDataURL()
      : null;
    const match = matchWindowAudioCandidate(item.entry, input.audioEntries);

    videoCatalog.set(item.key, {
      key: item.key,
      entry: item.entry,
      source: item.entry.source,
      title,
      thumbnailDataUrl,
      appIconDataUrl,
      subtitle: null,
      isPrimary: false,
      resolutionLabel: null,
      frequency: null,
    });
    videoCards.push({
      key: item.key,
      kind: "window",
      title,
      subtitle: null,
      isPrimary: false,
      resolutionLabel: null,
      frequency: null,
      thumbnailDataUrl,
      appIconDataUrl,
      hasMatchedAudio: match.matchedAudioKey !== null,
      matchedAudioKey: match.matchedAudioKey,
      hasMultipleMatchedAudio: match.hasMultipleMatchedAudio,
      isLive: item.key === input.activeSourceKey,
    });
  }

  const audioOptions = buildAudioOptionsForVideoCatalog(videoCatalog, input.audioEntries);
  return { videoCards, videoCatalog, audioOptions };
}

export function buildAudioOptionsForVideoCatalog(
  videoCatalog: ReadonlyMap<string, ResolvedVideoEntry>,
  audioEntries: readonly ResolvedAudioEntry[],
): PickerAudioOption[] {
  const windowEntries: ResolvedVideoEntry[] = [];
  for (const item of videoCatalog.values()) {
    if (item.source.kind === "windows_window") {
      windowEntries.push(item);
    }
  }

  const unmatchedCounts = new Map<string, number>();
  const matchedWindowsByAudio = new Map<string, ResolvedVideoEntry[]>();

  for (const audio of audioEntries) {
    if (audio.kind !== "application") continue;
    const matched = windowEntries.filter((win) => {
      if (win.source.kind !== "windows_window" || audio.pid === null) return false;
      if (win.source.owner_pid === audio.pid) return true;
      return win.entry.descendant_pids?.includes(audio.pid) ?? false;
    });
    matchedWindowsByAudio.set(audio.key, matched);
    if (matched.length === 0) {
      const normalized = audio.cleanName.toLowerCase();
      unmatchedCounts.set(normalized, (unmatchedCounts.get(normalized) ?? 0) + 1);
    }
  }

  const unmatchedSeen = new Map<string, number>();
  const options: PickerAudioOption[] = [];

  for (const audio of audioEntries) {
    if (audio.kind === "system") {
      options.push({
        key: audio.key,
        kind: "system",
        label: audio.cleanName,
        detail: audio.detail,
        available: audio.available,
        unavailableReason: audio.unavailableReason,
        appIconDataUrl: null,
        pid: null,
        matchedWindowKeys: [],
      });
      continue;
    }

    const matched = matchedWindowsByAudio.get(audio.key) ?? [];
    if (matched.length > 0) {
      const firstWindow = matched[0]!;
      const label = audio.cleanName !== "Application" ? audio.cleanName : firstWindow.title;
      const detail = firstWindow.title !== label ? firstWindow.title : null;
      const appIconDataUrl = matched.find((item) => item.appIconDataUrl)?.appIconDataUrl ?? null;
      options.push({
        key: audio.key,
        kind: "application",
        label,
        detail,
        available: audio.available,
        unavailableReason: audio.unavailableReason,
        appIconDataUrl,
        pid: audio.pid,
        matchedWindowKeys: matched.map((item) => item.key),
      });
      continue;
    }

    const normalized = audio.cleanName.toLowerCase();
    const total = unmatchedCounts.get(normalized) ?? 0;
    const seenIndex = (unmatchedSeen.get(normalized) ?? 0) + 1;
    unmatchedSeen.set(normalized, seenIndex);
    const label = total > 1 ? `${audio.cleanName} Stream ${seenIndex}` : audio.cleanName;
    options.push({
      key: audio.key,
      kind: "application",
      label,
      detail: null,
      available: audio.available,
      unavailableReason: audio.unavailableReason,
      appIconDataUrl: null,
      pid: audio.pid,
      matchedWindowKeys: [],
    });
  }

  return options;
}

export function mapWindowsScreenShareError(error: unknown): PickerStatusMessage {
  const rawMessage = error instanceof Error ? error.message : String(error ?? "");
  const lower = rawMessage.toLowerCase();

  if (lower.includes("unsupportedhdr") || lower.includes("hdr capture") || lower.includes("hdr")) {
    return {
      variant: "error",
      message: "This display has HDR enabled. Disable HDR in Windows Display Settings or share a standard SDR display.",
    };
  }
  if (
    lower.includes("permissiondenied")
    || lower.includes("permission was denied")
    || lower.includes("access denied")
    || lower.includes("e_accessdenied")
  ) {
    return {
      variant: "error",
      message: "Screen capture permission was denied. Elevated (administrator) windows cannot be captured directly \u2014 try sharing the entire screen instead.",
      action: "view-screens",
    };
  }
  if (
    lower.includes("sourceexpired")
    || lower.includes("audio source expired")
    || lower.includes("choose an audio source")
  ) {
    return {
      variant: "warning",
      message: "The selected audio source is no longer available. Audio sources have been refreshed \u2014 try again.",
    };
  }
  if (
    lower.includes("sourceunavailable")
    || lower.includes("source closed")
    || lower.includes("no longer available")
    || lower.includes("source ended")
    || lower.includes("minimized")
  ) {
    return {
      variant: "warning",
      message: "The selected screen or window closed or was minimized. Choose another source.",
    };
  }
  if (
    lower.includes("encoderunavailable")
    || lower.includes("hardware encoder")
    || lower.includes("hardware encoding is unavailable")
  ) {
    return {
      variant: "error",
      message: "Hardware video encoding is unavailable or busy. Lower your stream quality in Voice & Video settings and try again.",
    };
  }
  if (
    lower.includes("devicelost")
    || lower.includes("graphics device was lost")
    || lower.includes("timed out")
    || lower.includes("timeout")
  ) {
    return {
      variant: "error",
      message: "Windows graphics capture was interrupted or timed out. Select a source to try again.",
    };
  }
  if (lower.includes("screen audio capture failed")) {
    return {
      variant: "warning",
      message: "Audio capture failed for the selected source. Try sharing with Video only or System audio.",
    };
  }
  return {
    variant: "error",
    message: "Could not start screen sharing. Select a source and try again.",
  };
}

export function buildPickerThemePayload(
  snapshot: SystemThemeSnapshot,
  appearance: InitialWindowAppearance,
): PickerThemePayload {
  const polarity: "dark" | "light" = snapshot.shouldUseDarkColors ? "dark" : "light";
  const colorOverrides: Record<string, string> = {};

  if (!snapshot.inForcedColorsMode && snapshot.externalTheme?.status === "valid") {
    const theme = snapshot.externalTheme.theme;
    const baseColors = theme.colors;
    const polarityColors = polarity === "dark" ? theme.dark : theme.light;
    for (const tokenKey of EXTERNAL_THEME_COLOR_TOKENS) {
      const value = polarityColors?.[tokenKey] ?? baseColors?.[tokenKey];
      if (typeof value === "string" && HEX_COLOR_RE.test(value)) {
        colorOverrides[`--app-color-${tokenKey}`] = value.toLowerCase();
      }
    }
  }

  return {
    polarity,
    accentColor: snapshot.accentColor && HEX_COLOR_RE.test(snapshot.accentColor)
      ? snapshot.accentColor.toLowerCase()
      : null,
    inForcedColorsMode: Boolean(snapshot.inForcedColorsMode),
    prefersReducedTransparency: Boolean(snapshot.prefersReducedTransparency),
    useAcrylic: appearance.backgroundMaterial === "acrylic"
      && !snapshot.prefersReducedTransparency
      && !snapshot.inForcedColorsMode,
    colorOverrides,
  };
}

export function buildPickerStrings(): Record<string, string> {
  const t = nativeI18n.t.bind(nativeI18n);
  return {
    titleStart: t("voice.screenShare.title", { defaultValue: "Share screen" }),
    titleSwitch: t("voice.screenShare.picker.titleSwitch", { defaultValue: "Switch screen share" }),
    refreshTooltip: t("voice.screenShare.source.refresh", { defaultValue: "Refresh sources" }),
    closeTooltip: t("common.actions.close", { defaultValue: "Close" }),
    tabAll: t("voice.screenShare.picker.tabAll", { defaultValue: "All" }),
    tabScreens: t("voice.screenShare.picker.tabScreens", { defaultValue: "Screens" }),
    tabWindows: t("voice.screenShare.picker.tabWindows", { defaultValue: "Windows" }),
    searchPlaceholder: t("voice.screenShare.picker.searchPlaceholder", { defaultValue: "Filter windows..." }),
    sectionScreens: t("voice.screenShare.picker.sectionScreens", { defaultValue: "Screens" }),
    sectionWindows: t("voice.screenShare.picker.sectionWindows", { defaultValue: "Windows" }),
    missingWindow: t("voice.screenShare.picker.missingWindow", { defaultValue: "Missing a window?" }),
    missingWindowHelp: t("voice.screenShare.picker.missingWindowHelp", {
      defaultValue: "Minimized windows and exclusive fullscreen games cannot be captured by Windows. Restore the window or switch the game to Borderless Windowed mode, then refresh.",
    }),
    primaryBadge: t("voice.screenShare.picker.primaryBadge", { defaultValue: "Primary" }),
    liveBadge: t("voice.screenShare.picker.liveBadge", { defaultValue: "Live" }),
    matchedBadge: t("voice.screenShare.picker.matchedBadge", { defaultValue: "Matched" }),
    audioGroupApps: t("voice.screenShare.picker.audioGroupApps", { defaultValue: "Applications" }),
    videoOnly: t("voice.screenShare.audio.modes.none.title", { defaultValue: "Video only" }),
    systemAudio: t("voice.screenShare.picker.systemAudio", { defaultValue: "System audio" }),
    systemAudioDetail: t("voice.screenShare.picker.systemAudioDetail", { defaultValue: "Excludes call" }),
    includeSystemAudio: t("voice.screenShare.picker.includeSystemAudio", { defaultValue: "Include system audio" }),
    noSoundDetected: t("voice.screenShare.picker.noSoundDetected", { defaultValue: "No sound detected \u00B7 Use system audio" }),
    soundDetectedInclude: t("voice.screenShare.picker.soundDetectedInclude", { defaultValue: "Sound detected \u00B7 Include" }),
    audioUnavailableDefault: t("voice.screenShare.picker.audioUnavailable", {
      defaultValue: "System & app audio require Windows 11 or Windows 10 build 20348+.",
    }),
    audioLabel: t("voice.screenShare.audio.title", { defaultValue: "Audio" }),
    muteAudioTooltip: t("voice.screenShare.picker.muteAudio", { defaultValue: "Mute share audio (M)" }),
    unmuteAudioTooltip: t("voice.screenShare.picker.unmuteAudio", { defaultValue: "Include share audio (M)" }),
    stopSharing: t("voice.controls.stopScreenShare", { defaultValue: "Stop screen share" }),
    cancel: t("common.actions.cancel", { defaultValue: "Cancel" }),
    shareAction: t("voice.screenShare.title", { defaultValue: "Share screen" }),
    switchAction: t("voice.screenShare.picker.switchAction", { defaultValue: "Switch stream" }),
    starting: t("voice.screenShare.picker.starting", { defaultValue: "Starting..." }),
    emptySources: t("voice.screenShare.source.empty", { defaultValue: "No screens or windows are available to share." }),
    emptySearch: t("voice.screenShare.picker.emptySearch", { defaultValue: "No windows match your filter." }),
    viewScreensAction: t("voice.screenShare.picker.viewScreens", { defaultValue: "View screens" }),
    newWindowsSingle: t("voice.screenShare.picker.newWindowSingle", { defaultValue: "1 new window found \u2193" }),
    newWindowsMany: t("voice.screenShare.picker.newWindowMany", { defaultValue: "{{count}} new windows found \u2193" }),
  };
}
