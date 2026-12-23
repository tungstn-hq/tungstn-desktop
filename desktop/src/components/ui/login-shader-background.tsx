import { useCallback, useEffect, useRef, useState } from "react";
import { useResolvedThemePolarity, type ThemePolarity } from "@/features/theming";

export const LOGIN_SHADER_PRESET_IDS = [
  "tungstn",
  "glacier",
  "moss",
  "ember",
  "amethyst",
  "sakura",
  "oled",
] as const;

export type LoginShaderPresetId = (typeof LOGIN_SHADER_PRESET_IDS)[number];

const LOGIN_SHADER_PRESET_SET = new Set<string>(LOGIN_SHADER_PRESET_IDS);

interface FallbackPaletteStops {
  readonly dark: readonly [string, string, string, string, string];
  readonly light: readonly [string, string, string, string, string];
}

// Mirrors SHADER_LUT_PRESETS stops ([0], [1], [2], [3], [6/7]) for instant zero-flash CSS fallback.
const FALLBACK_PALETTE_STOPS: Record<LoginShaderPresetId, FallbackPaletteStops> = {
  tungstn: {
    dark: ["#051126", "#071D3D", "#06283D", "#0E5FE8", "#27E8A7"],
    light: ["#EDF8FF", "#D4F1FF", "#D9FAEE", "#38BDF8", "#10C98F"],
  },
  glacier: {
    dark: ["#04101B", "#082034", "#0C3B5E", "#0E6B9C", "#38E8FF"],
    light: ["#F0F9FF", "#E0F2FE", "#BAE6FD", "#7DD3FC", "#0D9488"],
  },
  moss: {
    dark: ["#04120C", "#082419", "#0E422C", "#126E47", "#5EEAD4"],
    light: ["#F2FBF6", "#DCFCE7", "#A7F3D0", "#6EE7B7", "#14B8A6"],
  },
  ember: {
    dark: ["#140905", "#29120A", "#5C2210", "#9A3412", "#FDE047"],
    light: ["#FFFBEB", "#FEF3C7", "#FDE68A", "#FDBA74", "#F59E0B"],
  },
  amethyst: {
    dark: ["#090616", "#160E30", "#2E1A66", "#4C1D95", "#38E4FF"],
    light: ["#FAF5FF", "#F3E8FF", "#E9D5FF", "#C4B5FD", "#10B981"],
  },
  sakura: {
    dark: ["#15080D", "#2A101A", "#5C1B33", "#9F1239", "#FDA4AF"],
    light: ["#FFF1F2", "#FFE4E6", "#FECDD3", "#FDA4AF", "#FB7185"],
  },
  oled: {
    dark: ["#000000", "#060B18", "#0E1F45", "#1D4ED8", "#27E8A7"],
    light: ["#FFFFFF", "#F1F5F9", "#CBD5E1", "#94A3B8", "#059669"],
  },
};

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  const num = Number.parseInt(clean, 16);
  const r = (num >> 16) & 255;
  const g = (num >> 8) & 255;
  const b = num & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function mapDesktopPresetToShaderPreset(rawPreset: string | undefined): LoginShaderPresetId {
  if (!rawPreset || rawPreset === "default" || rawPreset === "system") {
    return "tungstn";
  }
  return LOGIN_SHADER_PRESET_SET.has(rawPreset)
    ? (rawPreset as LoginShaderPresetId)
    : "tungstn";
}

export function buildLoginShaderSrc(theme: ThemePolarity, preset: LoginShaderPresetId): string {
  const safeTheme: ThemePolarity = theme === "light" ? "light" : "dark";
  const safePreset: LoginShaderPresetId = LOGIN_SHADER_PRESET_SET.has(preset)
    ? preset
    : "tungstn";
  return `./login-shader.html#theme=${safeTheme}&preset=${safePreset}`;
}

export function buildLoginShaderFallbackBackground(
  theme: ThemePolarity,
  preset: LoginShaderPresetId,
): { backgroundColor: string; backgroundImage: string } {
  const stops = FALLBACK_PALETTE_STOPS[preset] ?? FALLBACK_PALETTE_STOPS.tungstn;
  if (preset === "tungstn") {
    if (theme === "light") {
      return {
        backgroundColor: "#EDF8FF",
        backgroundImage:
          "radial-gradient(circle at 74% 38%, rgba(56, 189, 248, 0.42), transparent 46%), radial-gradient(circle at 22% 24%, rgba(16, 201, 143, 0.25), transparent 44%), linear-gradient(135deg, #D4F1FF 0%, #EDF8FF 52%, #D9FAEE 100%)",
      };
    }
    return {
      backgroundColor: "#051126",
      backgroundImage:
        "radial-gradient(circle at 74% 38%, rgba(14, 95, 232, 0.48), transparent 48%), radial-gradient(circle at 24% 26%, rgba(39, 232, 167, 0.22), transparent 42%), linear-gradient(135deg, #051126 0%, #071D3D 52%, #06283D 100%)",
    };
  }

  const p = theme === "light" ? stops.light : stops.dark;
  if (theme === "light") {
    return {
      backgroundColor: p[0],
      backgroundImage: `radial-gradient(circle at 74% 38%, ${hexToRgba(p[3], 0.42)}, transparent 46%), radial-gradient(circle at 22% 24%, ${hexToRgba(p[4], 0.24)}, transparent 44%), linear-gradient(135deg, ${p[1]} 0%, ${p[0]} 52%, ${p[2]} 100%)`,
    };
  }
  return {
    backgroundColor: p[0],
    backgroundImage: `radial-gradient(circle at 74% 38%, ${hexToRgba(p[3], 0.46)}, transparent 48%), radial-gradient(circle at 24% 26%, ${hexToRgba(p[4], 0.22)}, transparent 42%), linear-gradient(135deg, ${p[0]} 0%, ${p[1]} 52%, ${p[2]} 100%)`,
  };
}

interface ShaderThemeConfig {
  theme: ThemePolarity;
  preset: LoginShaderPresetId;
}

function readDocumentShaderConfig(fallbackPolarity: ThemePolarity): ShaderThemeConfig {
  if (typeof document === "undefined") {
    return { theme: fallbackPolarity, preset: "tungstn" };
  }
  const rawTheme = document.documentElement.dataset.theme;
  const theme: ThemePolarity =
    rawTheme === "light" || rawTheme === "dark" ? rawTheme : fallbackPolarity;
  const preset = mapDesktopPresetToShaderPreset(document.documentElement.dataset.themePreset);
  return { theme, preset };
}

export function LoginShaderBackground() {
  const resolvedPolarity = useResolvedThemePolarity();
  const [config, setConfig] = useState<ShaderThemeConfig>(() =>
    readDocumentShaderConfig(resolvedPolarity),
  );
  // Keep iframe src stable after initial mount; live updates flow via validated postMessage.
  const [initialSrc] = useState<string>(() =>
    buildLoginShaderSrc(config.theme, config.preset),
  );

  const containerRef = useRef<HTMLDivElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const latestConfigRef = useRef<ShaderThemeConfig>(config);
  const prevPostedConfigRef = useRef<ShaderThemeConfig>(config);
  latestConfigRef.current = config;

  const postShaderConfig = useCallback((next: ShaderThemeConfig, immediate: boolean) => {
    iframeRef.current?.contentWindow?.postMessage(
      {
        type: "tungstn:shader-config",
        theme: next.theme,
        preset: next.preset,
        immediate,
      },
      "*",
    );
  }, []);

  const postWindowFocus = useCallback((focused: boolean) => {
    iframeRef.current?.contentWindow?.postMessage(
      {
        type: "tungstn:shader-window-focus",
        focused,
      },
      "*",
    );
  }, []);

  // Sync theme polarity & preset changes from both apply-theme subscriptions and root data-* mutations.
  useEffect(() => {
    const syncFromDocument = () => {
      const next = readDocumentShaderConfig(resolvedPolarity);
      setConfig((prev) =>
        prev.theme === next.theme && prev.preset === next.preset ? prev : next,
      );
    };

    syncFromDocument();

    if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
      return;
    }

    const observer = new MutationObserver(syncFromDocument);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-theme-preset"],
    });
    return () => observer.disconnect();
  }, [resolvedPolarity]);

  // Push smooth theme/preset transitions to the sandboxed shader iframe without reloading it.
  useEffect(() => {
    const prev = prevPostedConfigRef.current;
    if (prev.theme === config.theme && prev.preset === config.preset) {
      return;
    }
    prevPostedConfigRef.current = config;
    postShaderConfig(config, false);
  }, [config, postShaderConfig]);

  // Forward subtle pointer parallax to the sandboxed iframe while keeping pointer-events disabled on it.
  useEffect(() => {
    if (typeof window === "undefined") return;

    const motionQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    let reducedMotion = Boolean(motionQuery?.matches);
    let rafId = 0;
    let pendingPoint: { x: number; y: number } | null = null;

    const cancelPendingFrame = () => {
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      pendingPoint = null;
    };

    const postDeactivate = () => {
      cancelPendingFrame();
      iframeRef.current?.contentWindow?.postMessage(
        { type: "tungstn:shader-pointer", active: false },
        "*",
      );
    };

    const flushPoint = () => {
      rafId = 0;
      if (reducedMotion || !pendingPoint) return;
      const point = pendingPoint;
      pendingPoint = null;
      iframeRef.current?.contentWindow?.postMessage(
        {
          type: "tungstn:shader-pointer",
          x: point.x,
          y: point.y,
          active: true,
        },
        "*",
      );
    };

    const handlePointerMove = (event: PointerEvent) => {
      if (reducedMotion || event.pointerType === "touch") return;
      const rect = containerRef.current?.getBoundingClientRect();
      const width = rect && rect.width > 0 ? rect.width : window.innerWidth;
      const height = rect && rect.height > 0 ? rect.height : window.innerHeight;
      if (width <= 0 || height <= 0) return;
      const left = rect ? rect.left : 0;
      const top = rect ? rect.top : 0;
      pendingPoint = {
        x: Math.max(0, Math.min(1, (event.clientX - left) / width)),
        y: Math.max(0, Math.min(1, (event.clientY - top) / height)),
      };
      if (rafId === 0) {
        rafId = window.requestAnimationFrame(flushPoint);
      }
    };

    const handleMotionChange = (event: MediaQueryListEvent) => {
      reducedMotion = event.matches;
      if (reducedMotion) {
        postDeactivate();
      }
    };

    const handleWindowBlur = () => {
      postDeactivate();
      postWindowFocus(false);
    };

    const handleWindowFocus = () => {
      postWindowFocus(true);
    };

    window.addEventListener("pointermove", handlePointerMove, { passive: true });
    window.addEventListener("blur", handleWindowBlur);
    window.addEventListener("focus", handleWindowFocus);
    document.documentElement.addEventListener("pointerleave", postDeactivate, { passive: true });
    motionQuery?.addEventListener?.("change", handleMotionChange);

    return () => {
      cancelPendingFrame();
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("blur", handleWindowBlur);
      window.removeEventListener("focus", handleWindowFocus);
      document.documentElement.removeEventListener("pointerleave", postDeactivate);
      motionQuery?.removeEventListener?.("change", handleMotionChange);
    };
  }, [postWindowFocus]);

  const handleIframeLoad = useCallback(() => {
    if (typeof document !== "undefined" && typeof document.hasFocus === "function" && !document.hasFocus()) {
      postWindowFocus(false);
    }
    const latest = latestConfigRef.current;
    prevPostedConfigRef.current = latest;
    postShaderConfig(latest, true);
  }, [postShaderConfig, postWindowFocus]);

  const fallbackStyle = buildLoginShaderFallbackBackground(config.theme, config.preset);
  const ditherOverlayStyle =
    config.theme === "light"
      ? {
          backgroundImage:
            "radial-gradient(circle at 1px 1px, rgba(11, 95, 255, 0.11) 0.75px, transparent 0), radial-gradient(circle at 3px 3px, rgba(16, 201, 143, 0.09) 0.75px, transparent 0)",
          backgroundSize: "4px 4px",
        }
      : {
          backgroundImage:
            "radial-gradient(circle at 1px 1px, rgba(56, 228, 255, 0.14) 0.75px, transparent 0), radial-gradient(circle at 3px 3px, rgba(39, 232, 167, 0.10) 0.75px, transparent 0)",
          backgroundSize: "4px 4px",
        };

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden"
      style={fallbackStyle}
    >
      <div
        className="pointer-events-none absolute inset-0 opacity-75"
        style={ditherOverlayStyle}
      />
      <iframe
        ref={iframeRef}
        title="Login Shader Background"
        aria-hidden="true"
        tabIndex={-1}
        className="pointer-events-none absolute inset-0 h-full w-full border-0 opacity-100"
        sandbox="allow-scripts"
        src={initialSrc}
        onLoad={handleIframeLoad}
      />
    </div>
  );
}
