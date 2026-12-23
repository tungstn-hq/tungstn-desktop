import { useSyncExternalStore } from "react";
import type {
  SystemThemeSnapshot,
  TransparentMaterialBackend,
} from "@/core/platform/system-theme";
import { oklchStringToRgbTriplet, type ResolvedTheme } from "./derive-system-theme";
import {
  isValidThemePresetId,
  THEME_COLOR_TOKEN_KEYS,
  type ThemeColorTokenKey,
  type ThemePolarity,
  type ThemePresetId,
} from "./presets";

const EMOJI_PICKER_RGB_TOKENS = [
  {
    cssVar: "--app-emoji-picker-rgb-background",
    tokenKey: "popover",
    darkFallback: "10, 19, 32",
    lightFallback: "251, 253, 255",
  },
  {
    cssVar: "--app-emoji-picker-rgb-color",
    tokenKey: "popover-foreground",
    darkFallback: "242, 248, 252",
    lightFallback: "12, 22, 38",
  },
  {
    cssVar: "--app-emoji-picker-rgb-accent",
    tokenKey: "primary",
    darkFallback: "43, 106, 219",
    lightFallback: "36, 95, 212",
  },
  {
    cssVar: "--app-emoji-picker-rgb-input",
    tokenKey: "background",
    darkFallback: "5, 11, 22",
    lightFallback: "240, 248, 253",
  },
] as const satisfies ReadonlyArray<{
  cssVar: string;
  tokenKey: ThemeColorTokenKey;
  darkFallback: string;
  lightFallback: string;
}>;

export interface TransparentMaterialDocumentState {
  active: boolean;
  backend?: TransparentMaterialBackend;
}

export function resolveTransparentMaterialDocumentState(input: {
  enabled: boolean;
  systemSnapshot: SystemThemeSnapshot;
}): TransparentMaterialDocumentState {
  const caps = input.systemSnapshot.transparentMaterial;
  const active =
    input.enabled
    && !input.systemSnapshot.inForcedColorsMode
    && !input.systemSnapshot.prefersReducedTransparency
    && caps.supported
    && (!caps.requiresRestart || caps.windowTransparent)
    && caps.backend !== "unsupported";

  if (active) {
    return { active: true, backend: caps.backend };
  }
  return { active: false };
}

let currentPolarity: ThemePolarity = "dark";
const polarityListeners = new Set<() => void>();

function notifyPolarity(next: ThemePolarity, previous: ThemePolarity): void {
  const changed = currentPolarity !== next || previous !== next;
  currentPolarity = next;
  if (!changed) return;
  polarityListeners.forEach((listener) => listener());
}

export function subscribeResolvedThemePolarity(listener: () => void): () => void {
  polarityListeners.add(listener);
  return () => {
    polarityListeners.delete(listener);
  };
}

export function getResolvedThemePolarity(): ThemePolarity {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.dataset.theme;
    if (attr === "light" || attr === "dark") {
      return attr;
    }
  }
  return currentPolarity;
}

export function useResolvedThemePolarity(): ThemePolarity {
  return useSyncExternalStore(
    subscribeResolvedThemePolarity,
    getResolvedThemePolarity,
    () => "dark",
  );
}

let currentPreset: ThemePresetId = "default";
let currentPresetFromDocument = false;
const presetListeners = new Set<() => void>();
let presetObserver: MutationObserver | null = null;

function isDocumentRoot(root: HTMLElement): boolean {
  return typeof document !== "undefined" && root === document.documentElement;
}

function notifyPreset(next: ThemePresetId, previous: ThemePresetId): void {
  const changed = currentPreset !== next || previous !== next;
  currentPreset = next;
  if (!changed) return;
  presetListeners.forEach((listener) => listener());
}

function ensurePresetObserver(): void {
  if (
    presetObserver !== null
    || typeof document === "undefined"
    || typeof MutationObserver === "undefined"
  ) {
    return;
  }
  const root = document.documentElement;
  if (!root) return;

  const currentAttr = root.dataset.themePreset;
  if (isValidThemePresetId(currentAttr)) {
    currentPreset = currentAttr;
    currentPresetFromDocument = true;
  } else if (currentAttr !== undefined || currentPresetFromDocument) {
    currentPreset = "default";
    currentPresetFromDocument = true;
  }

  presetObserver = new MutationObserver(() => {
    const attr = document.documentElement.dataset.themePreset;
    const next: ThemePresetId = isValidThemePresetId(attr) ? attr : "default";
    currentPresetFromDocument = true;
    notifyPreset(next, currentPreset);
  });
  presetObserver.observe(root, {
    attributes: true,
    attributeFilter: ["data-theme-preset"],
  });
}

function teardownPresetObserverIfUnused(): void {
  if (presetListeners.size > 0 || presetObserver === null) {
    return;
  }
  presetObserver.disconnect();
  presetObserver = null;
}

export function subscribeResolvedThemePreset(listener: () => void): () => void {
  presetListeners.add(listener);
  ensurePresetObserver();
  return () => {
    presetListeners.delete(listener);
    teardownPresetObserverIfUnused();
  };
}

export function getResolvedThemePreset(): ThemePresetId {
  if (typeof document !== "undefined") {
    const attr = document.documentElement.dataset.themePreset;
    if (isValidThemePresetId(attr)) {
      return attr;
    }
    if (attr !== undefined || currentPresetFromDocument) {
      return "default";
    }
  }
  return currentPreset;
}

export function useResolvedThemePreset(): ThemePresetId {
  return useSyncExternalStore(
    subscribeResolvedThemePreset,
    getResolvedThemePreset,
    () => "default",
  );
}

function resolvePreviousPreset(root: HTMLElement): ThemePresetId {
  const previousAttr = root.dataset.themePreset;
  if (isValidThemePresetId(previousAttr)) {
    return previousAttr;
  }
  if (previousAttr !== undefined || (isDocumentRoot(root) && currentPresetFromDocument)) {
    return "default";
  }
  return currentPreset;
}

export function applyResolvedThemeToDocument(
  resolved: ResolvedTheme,
  root: HTMLElement = document.documentElement,
  transparentMaterial?: TransparentMaterialDocumentState,
): void {
  const previousAttr = root.dataset.theme;
  const previousPolarity: ThemePolarity =
    previousAttr === "light" || previousAttr === "dark"
      ? previousAttr
      : currentPolarity;
  const previousPreset = resolvePreviousPreset(root);

  root.dataset.theme = resolved.polarity;
  root.dataset.themePreset = resolved.presetId;
  currentPresetFromDocument = isDocumentRoot(root);

  const materialBackend = transparentMaterial?.backend;
  const materialActive =
    !resolved.forcedColorsBypass
    && Boolean(transparentMaterial?.active)
    && materialBackend !== undefined
    && materialBackend !== "unsupported";

  if (materialActive) {
    root.dataset.transparentMaterial = "true";
    root.dataset.transparentMaterialBackend = materialBackend;
  } else {
    delete root.dataset.transparentMaterial;
    delete root.dataset.transparentMaterialBackend;
  }

  if (resolved.forcedColorsBypass) {
    root.style.removeProperty("color-scheme");
    root.style.removeProperty("scrollbar-color");
    root.style.removeProperty("--app-scrollbar-color");
    for (const key of THEME_COLOR_TOKEN_KEYS) {
      root.style.removeProperty(`--app-color-${key}`);
    }
    for (const entry of EMOJI_PICKER_RGB_TOKENS) {
      root.style.removeProperty(entry.cssVar);
    }
  } else {
    root.style.setProperty("color-scheme", resolved.polarity);
    root.style.setProperty("scrollbar-color", resolved.scrollbarColor);
    root.style.setProperty("--app-scrollbar-color", resolved.scrollbarColor);
    for (const key of THEME_COLOR_TOKEN_KEYS) {
      root.style.setProperty(`--app-color-${key}`, resolved.tokens[key]);
    }
    for (const entry of EMOJI_PICKER_RGB_TOKENS) {
      const fallback =
        resolved.polarity === "light" ? entry.lightFallback : entry.darkFallback;
      root.style.setProperty(
        entry.cssVar,
        oklchStringToRgbTriplet(resolved.tokens[entry.tokenKey], fallback),
      );
    }
  }

  notifyPolarity(resolved.polarity, previousPolarity);
  notifyPreset(resolved.presetId, previousPreset);
}
