import type {
  CreateExternalThemeTemplateResult,
  ExternalThemeColorMap,
  ExternalThemeFilePayload,
  ExternalThemeFileState,
  ExternalThemeTemplateSeed,
  RestartAppResult,
  SystemThemeSnapshot,
  SystemThemeSurfaces,
  TransparentMaterialBackend,
  TransparentMaterialCapabilities,
  WindowThemeUpdate,
} from "../../../electron/preload-api";
import { getElectronApi } from "./electron-api";

export type {
  CreateExternalThemeTemplateResult,
  ExternalThemeColorMap,
  ExternalThemeFilePayload,
  ExternalThemeFileState,
  ExternalThemeTemplateSeed,
  RestartAppResult,
  SystemThemeSnapshot,
  SystemThemeSurfaces,
  TransparentMaterialBackend,
  TransparentMaterialCapabilities,
  WindowThemeUpdate,
};

const HEX_6_RE = /^#[0-9a-f]{6}$/i;

const UNSUPPORTED_TRANSPARENT_MATERIAL: TransparentMaterialCapabilities = {
  supported: false,
  experimental: false,
  backend: "unsupported",
  requiresRestart: false,
  windowTransparent: false,
};

function matchMediaSafe(query: string): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return null;
  }
  return window.matchMedia(query);
}

export function getFallbackSystemThemeSnapshot(): SystemThemeSnapshot {
  const darkMedia = matchMediaSafe("(prefers-color-scheme: dark)");
  const forcedMedia = matchMediaSafe("(forced-colors: active)");
  const reducedTransparencyMedia = matchMediaSafe("(prefers-reduced-transparency: reduce)");
  return {
    platform: "other",
    shouldUseDarkColors: darkMedia ? darkMedia.matches : true,
    inForcedColorsMode: forcedMedia ? forcedMedia.matches : false,
    shouldUseHighContrastColors: false,
    prefersReducedTransparency: reducedTransparencyMedia ? reducedTransparencyMedia.matches : false,
    accentColor: null,
    surfaces: null,
    supportsSystemColors: false,
    externalTheme: null,
    transparentMaterial: { ...UNSUPPORTED_TRANSPARENT_MATERIAL },
  };
}

function augmentWithRendererMediaQueries(
  snapshot: SystemThemeSnapshot,
): SystemThemeSnapshot {
  const forcedMedia = matchMediaSafe("(forced-colors: active)");
  const reducedTransparencyMedia = matchMediaSafe("(prefers-reduced-transparency: reduce)");
  const inForcedColorsMode = snapshot.inForcedColorsMode || Boolean(forcedMedia?.matches);
  const prefersReducedTransparency =
    snapshot.prefersReducedTransparency || Boolean(reducedTransparencyMedia?.matches);
  if (
    inForcedColorsMode === snapshot.inForcedColorsMode
    && prefersReducedTransparency === snapshot.prefersReducedTransparency
  ) {
    return snapshot;
  }
  return {
    ...snapshot,
    inForcedColorsMode,
    prefersReducedTransparency,
  };
}

export async function getSystemThemeColors(): Promise<SystemThemeSnapshot> {
  const api = getElectronApi();
  if (!api?.getSystemThemeColors) {
    return getFallbackSystemThemeSnapshot();
  }
  try {
    return augmentWithRendererMediaQueries(await api.getSystemThemeColors());
  } catch {
    return getFallbackSystemThemeSnapshot();
  }
}

export function subscribeSystemThemeColors(
  listener: (snapshot: SystemThemeSnapshot) => void,
): () => void {
  const api = getElectronApi();
  const forcedMedia = matchMediaSafe("(forced-colors: active)");
  const reducedTransparencyMedia = matchMediaSafe("(prefers-reduced-transparency: reduce)");
  if (api?.onSystemThemeColorsChanged) {
    let disposed = false;
    const unsubscribeElectron = api.onSystemThemeColorsChanged((snapshot) => {
      if (!disposed) {
        listener(augmentWithRendererMediaQueries(snapshot));
      }
    });
    const onMediaQueryChange = () => {
      void getSystemThemeColors().then((snapshot) => {
        if (!disposed) {
          listener(snapshot);
        }
      });
    };
    forcedMedia?.addEventListener("change", onMediaQueryChange);
    reducedTransparencyMedia?.addEventListener("change", onMediaQueryChange);
    return () => {
      disposed = true;
      unsubscribeElectron();
      forcedMedia?.removeEventListener("change", onMediaQueryChange);
      reducedTransparencyMedia?.removeEventListener("change", onMediaQueryChange);
    };
  }

  const darkMedia = matchMediaSafe("(prefers-color-scheme: dark)");
  const emitFallback = () => listener(getFallbackSystemThemeSnapshot());
  darkMedia?.addEventListener("change", emitFallback);
  forcedMedia?.addEventListener("change", emitFallback);
  reducedTransparencyMedia?.addEventListener("change", emitFallback);
  return () => {
    darkMedia?.removeEventListener("change", emitFallback);
    forcedMedia?.removeEventListener("change", emitFallback);
    reducedTransparencyMedia?.removeEventListener("change", emitFallback);
  };
}

export async function setWindowTheme(
  update: WindowThemeUpdate,
): Promise<SystemThemeSnapshot | null> {
  if (!HEX_6_RE.test(update.backgroundColorHex)) {
    return null;
  }
  const api = getElectronApi();
  if (!api?.setWindowTheme) {
    return null;
  }
  try {
    const updated = await api.setWindowTheme({
      themeSource: update.themeSource,
      backgroundColorHex: update.backgroundColorHex.toLowerCase(),
      ...(typeof update.transparentMaterial === "boolean"
        ? { transparentMaterial: update.transparentMaterial }
        : {}),
    });
    return updated ? augmentWithRendererMediaQueries(updated) : null;
  } catch {
    return null;
  }
}

export async function restartForWindowTheme(): Promise<RestartAppResult> {
  const api = getElectronApi();
  if (!api?.restartForWindowTheme) {
    return { started: false, reason: "unavailable" };
  }
  try {
    return await api.restartForWindowTheme();
  } catch {
    return { started: false, reason: "unavailable" };
  }
}

let inFlightExternalThemeReload: Promise<SystemThemeSnapshot | null> | null = null;

export function reloadExternalThemeFile(): Promise<SystemThemeSnapshot | null> {
  const api = getElectronApi();
  if (!api?.reloadExternalThemeFile) {
    return Promise.resolve(null);
  }
  if (inFlightExternalThemeReload) {
    return inFlightExternalThemeReload;
  }
  const promise = api.reloadExternalThemeFile()
    .then((snapshot) => augmentWithRendererMediaQueries(snapshot))
    .catch(() => null)
    .finally(() => {
      if (inFlightExternalThemeReload === promise) {
        inFlightExternalThemeReload = null;
      }
    });
  inFlightExternalThemeReload = promise;
  return promise;
}

export async function createExternalThemeTemplate(
  seed?: ExternalThemeTemplateSeed,
): Promise<CreateExternalThemeTemplateResult | null> {
  const api = getElectronApi();
  if (!api?.createExternalThemeTemplate) {
    return null;
  }
  try {
    const result = await api.createExternalThemeTemplate(seed);
    return {
      ...result,
      snapshot: augmentWithRendererMediaQueries(result.snapshot),
    };
  } catch {
    return null;
  }
}
