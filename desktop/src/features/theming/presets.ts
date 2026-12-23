export type ThemePolarity = "dark" | "light";

export const THEME_COLOR_TOKEN_KEYS = [
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "destructive",
  "destructive-foreground",
  "success",
  "success-foreground",
  "warning",
  "warning-foreground",
  "border",
  "input",
  "ring",
  "sidebar",
  "sidebar-foreground",
  "sidebar-accent",
] as const;

export type ThemeColorTokenKey = (typeof THEME_COLOR_TOKEN_KEYS)[number];
export type ThemeColorTokens = Record<ThemeColorTokenKey, string>;

export interface ThemeVariantTokens {
  tokens: ThemeColorTokens;
  scrollbarColor: string;
  windowBackgroundHex: string;
}

export type ThemePresetId =
  | "default"
  | "glacier"
  | "moss"
  | "ember"
  | "amethyst"
  | "sakura"
  | "oled"
  | "system";

export interface ThemePresetDefinition {
  id: ThemePresetId;
  nameKey: string;
  defaultName: string;
  dark: ThemeVariantTokens;
  light: ThemeVariantTokens;
}

export interface ThemeCustomColors {
  primary?: string;
  background?: string;
  sidebar?: string;
}

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;

export function isValidHexColor(value: unknown): value is string {
  return typeof value === "string" && HEX_COLOR_RE.test(value.trim());
}

export function parseCustomThemeColors(raw: string): ThemeCustomColors {
  if (!raw || typeof raw !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return {};
    }
    const candidate = parsed as Record<string, unknown>;
    const result: ThemeCustomColors = {};
    if (isValidHexColor(candidate.primary)) result.primary = candidate.primary.trim().toUpperCase();
    if (isValidHexColor(candidate.background)) result.background = candidate.background.trim().toUpperCase();
    if (isValidHexColor(candidate.sidebar)) result.sidebar = candidate.sidebar.trim().toUpperCase();
    return result;
  } catch {
    return {};
  }
}

export function serializeCustomThemeColors(colors: ThemeCustomColors): string {
  const normalized: ThemeCustomColors = {};
  if (isValidHexColor(colors.primary)) normalized.primary = colors.primary.trim().toUpperCase();
  if (isValidHexColor(colors.background)) normalized.background = colors.background.trim().toUpperCase();
  if (isValidHexColor(colors.sidebar)) normalized.sidebar = colors.sidebar.trim().toUpperCase();
  if (Object.keys(normalized).length === 0) return "";
  return JSON.stringify(normalized);
}

const SHARED_STATUS_DARK_TOKENS = {
  destructive: "oklch(0.55 0.2 27)",
  "destructive-foreground": "oklch(0.985 0 0)",
  success: "oklch(0.6 0.17 145)",
  "success-foreground": "oklch(0.985 0 0)",
  warning: "oklch(0.7 0.15 85)",
  "warning-foreground": "oklch(0.15 0 0)",
} as const;

const SHARED_STATUS_LIGHT_TOKENS = {
  destructive: "oklch(0.58 0.21 28)",
  "destructive-foreground": "oklch(0.985 0 0)",
  success: "oklch(0.58 0.17 145)",
  "success-foreground": "oklch(0.985 0 0)",
  warning: "oklch(0.76 0.16 85)",
  "warning-foreground": "oklch(0.18 0.01 285)",
} as const;

// Nocturnal Cobalt (tungstn-web dark palette calibrated to desktop contrast)
const DEFAULT_DARK: ThemeVariantTokens = {
  scrollbarColor: "oklch(0.44 0.032 259 / 0.5) transparent",
  windowBackgroundHex: "#050b16",
  tokens: {
    background: "oklch(0.15 0.026 260)",
    foreground: "oklch(0.975 0.008 240)",
    card: "oklch(0.184 0.03 260)",
    "card-foreground": "oklch(0.975 0.008 240)",
    popover: "oklch(0.184 0.03 260)",
    "popover-foreground": "oklch(0.975 0.008 240)",
    primary: "oklch(0.55 0.185 261)",
    "primary-foreground": "oklch(0.985 0.006 240)",
    secondary: "oklch(0.25 0.034 260)",
    "secondary-foreground": "oklch(0.975 0.008 240)",
    muted: "oklch(0.218 0.028 260)",
    "muted-foreground": "oklch(0.68 0.03 253)",
    accent: "oklch(0.26 0.038 258)",
    "accent-foreground": "oklch(0.975 0.008 240)",
    destructive: "oklch(0.57 0.185 15)",
    "destructive-foreground": "oklch(0.985 0.006 240)",
    success: "oklch(0.67 0.135 164)",
    "success-foreground": "oklch(0.15 0.026 260)",
    warning: "oklch(0.72 0.14 85)",
    "warning-foreground": "oklch(0.15 0.026 260)",
    border: "oklch(0.31 0.034 259)",
    input: "oklch(0.31 0.034 259)",
    ring: "oklch(0.66 0.115 225)",
    sidebar: "oklch(0.124 0.022 260)",
    "sidebar-foreground": "oklch(0.975 0.008 240)",
    "sidebar-accent": "oklch(0.21 0.032 260)",
  },
};

// Aqua Daylight (tungstn-web light palette calibrated to desktop contrast)
const DEFAULT_LIGHT: ThemeVariantTokens = {
  scrollbarColor: "oklch(0.68 0.028 248 / 0.6) transparent",
  windowBackgroundHex: "#f0f8fd",
  tokens: {
    background: "oklch(0.975 0.011 236)",
    foreground: "oklch(0.2 0.036 260)",
    card: "oklch(0.994 0.004 236)",
    "card-foreground": "oklch(0.2 0.036 260)",
    popover: "oklch(0.994 0.004 236)",
    "popover-foreground": "oklch(0.2 0.036 260)",
    primary: "oklch(0.52 0.19 262)",
    "primary-foreground": "oklch(0.99 0.004 236)",
    secondary: "oklch(0.942 0.015 238)",
    "secondary-foreground": "oklch(0.21 0.036 260)",
    muted: "oklch(0.952 0.012 238)",
    "muted-foreground": "oklch(0.46 0.035 258)",
    accent: "oklch(0.926 0.02 240)",
    "accent-foreground": "oklch(0.21 0.036 260)",
    destructive: "oklch(0.54 0.185 15.5)",
    "destructive-foreground": "oklch(0.99 0.004 236)",
    success: "oklch(0.51 0.115 165)",
    "success-foreground": "oklch(0.99 0.004 236)",
    warning: "oklch(0.76 0.15 85)",
    "warning-foreground": "oklch(0.2 0.036 260)",
    border: "oklch(0.868 0.022 242)",
    input: "oklch(0.868 0.022 242)",
    ring: "oklch(0.52 0.19 262)",
    sidebar: "oklch(0.952 0.014 238)",
    "sidebar-foreground": "oklch(0.2 0.036 260)",
    "sidebar-accent": "oklch(0.916 0.022 240)",
  },
};

export const THEME_PRESETS: readonly ThemePresetDefinition[] = [
  {
    id: "default",
    nameKey: "settings.appearance.theme.presets.default",
    defaultName: "Tungstn",
    dark: DEFAULT_DARK,
    light: DEFAULT_LIGHT,
  },
  {
    id: "glacier",
    nameKey: "settings.appearance.theme.presets.glacier",
    defaultName: "Glacier",
    dark: {
      scrollbarColor: "oklch(0.44 0.02 238 / 0.5) transparent",
      windowBackgroundHex: "#080e16",
      tokens: {
        ...SHARED_STATUS_DARK_TOKENS,
        background: "oklch(0.15 0.018 240)",
        foreground: "oklch(0.975 0.006 230)",
        card: "oklch(0.185 0.022 240)",
        "card-foreground": "oklch(0.975 0.006 230)",
        popover: "oklch(0.185 0.022 240)",
        "popover-foreground": "oklch(0.975 0.006 230)",
        primary: "oklch(0.75 0.13 210)",
        "primary-foreground": "oklch(0.12 0.015 235)",
        secondary: "oklch(0.25 0.025 238)",
        "secondary-foreground": "oklch(0.975 0.006 230)",
        muted: "oklch(0.22 0.02 238)",
        "muted-foreground": "oklch(0.68 0.024 232)",
        accent: "oklch(0.26 0.028 234)",
        "accent-foreground": "oklch(0.975 0.006 230)",
        border: "oklch(0.31 0.024 238)",
        input: "oklch(0.31 0.024 238)",
        ring: "oklch(0.75 0.13 210)",
        sidebar: "oklch(0.125 0.016 242)",
        "sidebar-foreground": "oklch(0.975 0.006 230)",
        "sidebar-accent": "oklch(0.21 0.024 236)",
      },
    },
    light: {
      scrollbarColor: "oklch(0.68 0.018 235 / 0.6) transparent",
      windowBackgroundHex: "#f3f7fb",
      tokens: {
        ...SHARED_STATUS_LIGHT_TOKENS,
        background: "oklch(0.975 0.008 235)",
        foreground: "oklch(0.18 0.02 240)",
        card: "oklch(0.992 0.005 235)",
        "card-foreground": "oklch(0.18 0.02 240)",
        popover: "oklch(0.992 0.005 235)",
        "popover-foreground": "oklch(0.18 0.02 240)",
        primary: "oklch(0.52 0.14 220)",
        "primary-foreground": "oklch(0.99 0.004 230)",
        secondary: "oklch(0.94 0.012 235)",
        "secondary-foreground": "oklch(0.2 0.02 240)",
        muted: "oklch(0.95 0.01 235)",
        "muted-foreground": "oklch(0.46 0.024 238)",
        accent: "oklch(0.925 0.018 228)",
        "accent-foreground": "oklch(0.2 0.02 240)",
        border: "oklch(0.865 0.015 235)",
        input: "oklch(0.865 0.015 235)",
        ring: "oklch(0.52 0.14 220)",
        sidebar: "oklch(0.95 0.012 238)",
        "sidebar-foreground": "oklch(0.18 0.02 240)",
        "sidebar-accent": "oklch(0.915 0.018 230)",
      },
    },
  },
  {
    id: "moss",
    nameKey: "settings.appearance.theme.presets.moss",
    defaultName: "Forest Moss",
    dark: {
      scrollbarColor: "oklch(0.43 0.02 158 / 0.5) transparent",
      windowBackgroundHex: "#08100c",
      tokens: {
        ...SHARED_STATUS_DARK_TOKENS,
        background: "oklch(0.148 0.016 160)",
        foreground: "oklch(0.975 0.006 150)",
        card: "oklch(0.18 0.02 158)",
        "card-foreground": "oklch(0.975 0.006 150)",
        popover: "oklch(0.18 0.02 158)",
        "popover-foreground": "oklch(0.975 0.006 150)",
        primary: "oklch(0.75 0.15 155)",
        "primary-foreground": "oklch(0.12 0.015 160)",
        secondary: "oklch(0.245 0.022 158)",
        "secondary-foreground": "oklch(0.975 0.006 150)",
        muted: "oklch(0.215 0.018 158)",
        "muted-foreground": "oklch(0.67 0.022 154)",
        accent: "oklch(0.255 0.026 156)",
        "accent-foreground": "oklch(0.975 0.006 150)",
        border: "oklch(0.305 0.022 158)",
        input: "oklch(0.305 0.022 158)",
        ring: "oklch(0.75 0.15 155)",
        sidebar: "oklch(0.122 0.014 162)",
        "sidebar-foreground": "oklch(0.975 0.006 150)",
        "sidebar-accent": "oklch(0.205 0.022 158)",
      },
    },
    light: {
      scrollbarColor: "oklch(0.68 0.016 135 / 0.6) transparent",
      windowBackgroundHex: "#f5f8f2",
      tokens: {
        ...SHARED_STATUS_LIGHT_TOKENS,
        background: "oklch(0.975 0.009 130)",
        foreground: "oklch(0.18 0.018 150)",
        card: "oklch(0.992 0.006 130)",
        "card-foreground": "oklch(0.18 0.018 150)",
        popover: "oklch(0.992 0.006 130)",
        "popover-foreground": "oklch(0.18 0.018 150)",
        primary: "oklch(0.48 0.13 155)",
        "primary-foreground": "oklch(0.99 0.004 140)",
        secondary: "oklch(0.94 0.013 135)",
        "secondary-foreground": "oklch(0.2 0.018 150)",
        muted: "oklch(0.95 0.01 132)",
        "muted-foreground": "oklch(0.46 0.022 145)",
        accent: "oklch(0.925 0.018 142)",
        "accent-foreground": "oklch(0.2 0.018 150)",
        border: "oklch(0.865 0.016 135)",
        input: "oklch(0.865 0.016 135)",
        ring: "oklch(0.48 0.13 155)",
        sidebar: "oklch(0.95 0.014 135)",
        "sidebar-foreground": "oklch(0.18 0.018 150)",
        "sidebar-accent": "oklch(0.915 0.02 142)",
      },
    },
  },
  {
    id: "ember",
    nameKey: "settings.appearance.theme.presets.ember",
    defaultName: "Ember",
    dark: {
      scrollbarColor: "oklch(0.44 0.02 48 / 0.5) transparent",
      windowBackgroundHex: "#100a06",
      tokens: {
        ...SHARED_STATUS_DARK_TOKENS,
        background: "oklch(0.145 0.015 48)",
        foreground: "oklch(0.978 0.008 65)",
        card: "oklch(0.18 0.018 45)",
        "card-foreground": "oklch(0.978 0.008 65)",
        popover: "oklch(0.18 0.018 45)",
        "popover-foreground": "oklch(0.978 0.008 65)",
        primary: "oklch(0.75 0.15 58)",
        "primary-foreground": "oklch(0.12 0.015 45)",
        secondary: "oklch(0.245 0.02 48)",
        "secondary-foreground": "oklch(0.978 0.008 65)",
        muted: "oklch(0.215 0.016 48)",
        "muted-foreground": "oklch(0.68 0.022 55)",
        accent: "oklch(0.255 0.025 50)",
        "accent-foreground": "oklch(0.978 0.008 65)",
        border: "oklch(0.305 0.022 48)",
        input: "oklch(0.305 0.022 48)",
        ring: "oklch(0.75 0.15 58)",
        sidebar: "oklch(0.12 0.013 50)",
        "sidebar-foreground": "oklch(0.978 0.008 65)",
        "sidebar-accent": "oklch(0.205 0.02 50)",
      },
    },
    light: {
      scrollbarColor: "oklch(0.68 0.018 68 / 0.6) transparent",
      windowBackgroundHex: "#faf6ef",
      tokens: {
        ...SHARED_STATUS_LIGHT_TOKENS,
        background: "oklch(0.978 0.01 75)",
        foreground: "oklch(0.19 0.02 45)",
        card: "oklch(0.994 0.006 75)",
        "card-foreground": "oklch(0.19 0.02 45)",
        popover: "oklch(0.994 0.006 75)",
        "popover-foreground": "oklch(0.19 0.02 45)",
        primary: "oklch(0.54 0.16 42)",
        "primary-foreground": "oklch(0.99 0.004 70)",
        secondary: "oklch(0.942 0.014 70)",
        "secondary-foreground": "oklch(0.2 0.02 45)",
        muted: "oklch(0.952 0.012 72)",
        "muted-foreground": "oklch(0.47 0.024 55)",
        accent: "oklch(0.93 0.02 60)",
        "accent-foreground": "oklch(0.2 0.02 45)",
        border: "oklch(0.87 0.018 70)",
        input: "oklch(0.87 0.018 70)",
        ring: "oklch(0.54 0.16 42)",
        sidebar: "oklch(0.952 0.015 70)",
        "sidebar-foreground": "oklch(0.19 0.02 45)",
        "sidebar-accent": "oklch(0.92 0.022 60)",
      },
    },
  },
  {
    id: "amethyst",
    nameKey: "settings.appearance.theme.presets.amethyst",
    defaultName: "Amethyst",
    dark: {
      scrollbarColor: "oklch(0.44 0.028 295 / 0.5) transparent",
      windowBackgroundHex: "#0d0914",
      tokens: {
        ...SHARED_STATUS_DARK_TOKENS,
        background: "oklch(0.145 0.022 295)",
        foreground: "oklch(0.978 0.008 295)",
        card: "oklch(0.18 0.026 295)",
        "card-foreground": "oklch(0.978 0.008 295)",
        popover: "oklch(0.18 0.026 295)",
        "popover-foreground": "oklch(0.978 0.008 295)",
        primary: "oklch(0.76 0.15 300)",
        "primary-foreground": "oklch(0.12 0.02 295)",
        secondary: "oklch(0.25 0.03 296)",
        "secondary-foreground": "oklch(0.978 0.008 295)",
        muted: "oklch(0.215 0.025 296)",
        "muted-foreground": "oklch(0.68 0.028 295)",
        accent: "oklch(0.26 0.034 298)",
        "accent-foreground": "oklch(0.978 0.008 295)",
        border: "oklch(0.31 0.028 296)",
        input: "oklch(0.31 0.028 296)",
        ring: "oklch(0.76 0.15 300)",
        sidebar: "oklch(0.12 0.02 298)",
        "sidebar-foreground": "oklch(0.978 0.008 295)",
        "sidebar-accent": "oklch(0.205 0.028 298)",
      },
    },
    light: {
      scrollbarColor: "oklch(0.68 0.02 295 / 0.6) transparent",
      windowBackgroundHex: "#f8f5fc",
      tokens: {
        ...SHARED_STATUS_LIGHT_TOKENS,
        background: "oklch(0.978 0.01 295)",
        foreground: "oklch(0.18 0.022 295)",
        card: "oklch(0.994 0.006 295)",
        "card-foreground": "oklch(0.18 0.022 295)",
        popover: "oklch(0.994 0.006 295)",
        "popover-foreground": "oklch(0.18 0.022 295)",
        primary: "oklch(0.5 0.18 292)",
        "primary-foreground": "oklch(0.99 0.004 295)",
        secondary: "oklch(0.942 0.015 295)",
        "secondary-foreground": "oklch(0.2 0.022 295)",
        muted: "oklch(0.952 0.012 295)",
        "muted-foreground": "oklch(0.47 0.026 295)",
        accent: "oklch(0.928 0.022 294)",
        "accent-foreground": "oklch(0.2 0.022 295)",
        border: "oklch(0.87 0.018 295)",
        input: "oklch(0.87 0.018 295)",
        ring: "oklch(0.5 0.18 292)",
        sidebar: "oklch(0.952 0.016 295)",
        "sidebar-foreground": "oklch(0.18 0.022 295)",
        "sidebar-accent": "oklch(0.918 0.024 294)",
      },
    },
  },
  {
    id: "sakura",
    nameKey: "settings.appearance.theme.presets.sakura",
    defaultName: "Rosewood",
    dark: {
      scrollbarColor: "oklch(0.44 0.022 10 / 0.5) transparent",
      windowBackgroundHex: "#11090c",
      tokens: {
        ...SHARED_STATUS_DARK_TOKENS,
        background: "oklch(0.148 0.018 10)",
        foreground: "oklch(0.978 0.007 10)",
        card: "oklch(0.182 0.022 10)",
        "card-foreground": "oklch(0.978 0.007 10)",
        popover: "oklch(0.182 0.022 10)",
        "popover-foreground": "oklch(0.978 0.007 10)",
        primary: "oklch(0.76 0.14 12)",
        "primary-foreground": "oklch(0.12 0.018 10)",
        secondary: "oklch(0.25 0.024 10)",
        "secondary-foreground": "oklch(0.978 0.007 10)",
        muted: "oklch(0.218 0.02 10)",
        "muted-foreground": "oklch(0.68 0.024 10)",
        accent: "oklch(0.26 0.028 12)",
        "accent-foreground": "oklch(0.978 0.007 10)",
        border: "oklch(0.31 0.024 10)",
        input: "oklch(0.31 0.024 10)",
        ring: "oklch(0.76 0.14 12)",
        sidebar: "oklch(0.122 0.015 12)",
        "sidebar-foreground": "oklch(0.978 0.007 10)",
        "sidebar-accent": "oklch(0.208 0.024 12)",
      },
    },
    light: {
      scrollbarColor: "oklch(0.68 0.018 10 / 0.6) transparent",
      windowBackgroundHex: "#fbf5f6",
      tokens: {
        ...SHARED_STATUS_LIGHT_TOKENS,
        background: "oklch(0.98 0.009 12)",
        foreground: "oklch(0.185 0.02 10)",
        card: "oklch(0.995 0.005 12)",
        "card-foreground": "oklch(0.185 0.02 10)",
        popover: "oklch(0.995 0.005 12)",
        "popover-foreground": "oklch(0.185 0.02 10)",
        primary: "oklch(0.54 0.17 12)",
        "primary-foreground": "oklch(0.99 0.004 12)",
        secondary: "oklch(0.945 0.014 12)",
        "secondary-foreground": "oklch(0.2 0.02 10)",
        muted: "oklch(0.956 0.011 12)",
        "muted-foreground": "oklch(0.47 0.024 10)",
        accent: "oklch(0.932 0.02 12)",
        "accent-foreground": "oklch(0.2 0.02 10)",
        border: "oklch(0.875 0.016 12)",
        input: "oklch(0.875 0.016 12)",
        ring: "oklch(0.54 0.17 12)",
        sidebar: "oklch(0.956 0.014 10)",
        "sidebar-foreground": "oklch(0.185 0.02 10)",
        "sidebar-accent": "oklch(0.922 0.022 12)",
      },
    },
  },
  {
    id: "oled",
    nameKey: "settings.appearance.theme.presets.oled",
    defaultName: "Pitch OLED",
    dark: {
      scrollbarColor: "oklch(0.36 0.005 260 / 0.55) transparent",
      windowBackgroundHex: "#000000",
      tokens: {
        ...SHARED_STATUS_DARK_TOKENS,
        background: "oklch(0 0 0)",
        foreground: "oklch(0.985 0 0)",
        card: "oklch(0.09 0.004 260)",
        "card-foreground": "oklch(0.985 0 0)",
        popover: "oklch(0.11 0.005 260)",
        "popover-foreground": "oklch(0.985 0 0)",
        primary: "oklch(0.75 0.15 245)",
        "primary-foreground": "oklch(0.1 0 0)",
        secondary: "oklch(0.17 0.006 260)",
        "secondary-foreground": "oklch(0.985 0 0)",
        muted: "oklch(0.14 0.005 260)",
        "muted-foreground": "oklch(0.68 0.01 260)",
        accent: "oklch(0.18 0.01 255)",
        "accent-foreground": "oklch(0.985 0 0)",
        border: "oklch(0.24 0.006 260)",
        input: "oklch(0.24 0.006 260)",
        ring: "oklch(0.75 0.15 245)",
        sidebar: "oklch(0.04 0 0)",
        "sidebar-foreground": "oklch(0.985 0 0)",
        "sidebar-accent": "oklch(0.14 0.008 255)",
      },
    },
    light: {
      scrollbarColor: "oklch(0.55 0 0 / 0.6) transparent",
      windowBackgroundHex: "#ffffff",
      tokens: {
        ...SHARED_STATUS_LIGHT_TOKENS,
        background: "oklch(1 0 0)",
        foreground: "oklch(0.12 0 0)",
        card: "oklch(0.97 0 0)",
        "card-foreground": "oklch(0.12 0 0)",
        popover: "oklch(1 0 0)",
        "popover-foreground": "oklch(0.12 0 0)",
        primary: "oklch(0.44 0.18 255)",
        "primary-foreground": "oklch(1 0 0)",
        secondary: "oklch(0.92 0 0)",
        "secondary-foreground": "oklch(0.12 0 0)",
        muted: "oklch(0.94 0 0)",
        "muted-foreground": "oklch(0.38 0 0)",
        accent: "oklch(0.91 0.006 255)",
        "accent-foreground": "oklch(0.12 0 0)",
        border: "oklch(0.78 0 0)",
        input: "oklch(0.78 0 0)",
        ring: "oklch(0.44 0.18 255)",
        sidebar: "oklch(0.94 0 0)",
        "sidebar-foreground": "oklch(0.12 0 0)",
        "sidebar-accent": "oklch(0.89 0.006 255)",
      },
    },
  },
  {
    id: "system",
    nameKey: "settings.appearance.theme.presets.system",
    defaultName: "System",
    dark: DEFAULT_DARK,
    light: DEFAULT_LIGHT,
  },
] as const;

const PRESET_MAP = new Map<ThemePresetId, ThemePresetDefinition>(
  THEME_PRESETS.map((preset) => [preset.id, preset]),
);

export function isValidThemePresetId(value: unknown): value is ThemePresetId {
  return typeof value === "string" && PRESET_MAP.has(value as ThemePresetId);
}

export function getThemePreset(id: unknown): ThemePresetDefinition {
  if (isValidThemePresetId(id)) {
    return PRESET_MAP.get(id)!;
  }
  return PRESET_MAP.get("default")!;
}
