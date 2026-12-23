import { useSyncExternalStore } from "react";
import type {
  SystemThemeSnapshot,
  TransparentMaterialBackend,
} from "@/core/platform/system-theme";
import type { ResolvedTheme } from "./derive-system-theme";
import { THEME_COLOR_TOKEN_KEYS, type ThemePolarity } from "./presets";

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

  root.dataset.theme = resolved.polarity;
  root.dataset.themePreset = resolved.presetId;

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
  } else {
    root.style.setProperty("color-scheme", resolved.polarity);
    root.style.setProperty("scrollbar-color", resolved.scrollbarColor);
    root.style.setProperty("--app-scrollbar-color", resolved.scrollbarColor);
    for (const key of THEME_COLOR_TOKEN_KEYS) {
      root.style.setProperty(`--app-color-${key}`, resolved.tokens[key]);
    }
  }

  notifyPolarity(resolved.polarity, previousPolarity);
}
