import type { UsernameFont, UsernamePaint } from "@/generated/bindings";

// Publication dates are on the source pages, not inferred from a search crawl.
// Hex swatches are reproduced as published; their ordering/combinations and
// all font pairings are curated here. Creative Alive gives color directions,
// so Electric Twilight and Neon Forest use our own hex interpretations.
export const namePaletteSources = {
  jukebox: { publisher: "Jukebox", published: "2026-06-06", url: "https://www.jukeboxprint.com/blog/color-trends-2026" },
  creativeAlive: { publisher: "Creative Alive", published: "2026-04-29", url: "https://creativealive.com/2026-color-trend-report-duotone-mesh-lumen-gradients/" },
  madeGood: { publisher: "Made Good Designs", published: "2026-06-09", url: "https://madegooddesigns.com/color-palettes-for-summer/" },
  gleam: { publisher: "Gleam Studio", published: "2026-09-13", url: "https://www.gleamstudio.design/blog-post/color-trends-2026" },
  gradiently: { publisher: "Gradiently", published: "2026-10-01", url: "https://gradiently.design/guide/gradient-trends-2026" },
} as const;

export interface NameColorPreset {
  colors: readonly string[];
  source: keyof typeof namePaletteSources;
}

export const nameColorPresets = {
  acid_green: { colors: ["#C8F31D"], source: "jukebox" },
  hyper_violet: { colors: ["#B026FF"], source: "jukebox" },
  pistachio: { colors: ["#B5C99A"], source: "jukebox" },
  aqua_mist: { colors: ["#7A9E98"], source: "jukebox" },
  mulberry: { colors: ["#8B5A6B"], source: "jukebox" },
  faded_sky: { colors: ["#C9D8F0"], source: "jukebox" },
  electric_twilight: { colors: ["#6366F1", "#22D3EE", "#F472B6"], source: "creativeAlive" },
  neon_forest: { colors: ["#16A34A", "#A3E635", "#FDE047"], source: "creativeAlive" },
  acid_bloom: { colors: ["#C8F31D", "#B026FF", "#D4FF3F"], source: "jukebox" },
  holo_mist: { colors: ["#E8D5E0", "#C9D8F0", "#D6E8E0"], source: "jukebox" },
  lagoon: { colors: ["#3D6B66", "#7A9E98", "#C7D6D0"], source: "jukebox" },
  berry_silk: { colors: ["#5C2A3A", "#8B5A6B", "#E8D5E0"], source: "jukebox" },
  sunset_sorbet: { colors: ["#FF9A76", "#FF7EB3", "#B388EB"], source: "madeGood" },
  tropical_punch: { colors: ["#FF2E88", "#FF8C1A", "#7ED957", "#00B4D8"], source: "madeGood" },
  aero_wave: { colors: ["#5FD4E8", "#2563EB"], source: "gleam" },
  solar_citrus: { colors: ["#FFD000", "#FF9505", "#6ABF4B"], source: "madeGood" },
  plum_ember: { colors: ["#2A1B3D", "#A4508B", "#F5B971"], source: "gradiently" },
  gilded_bronze: { colors: ["#5A3E28", "#C9A66B", "#EFE3C8"], source: "gradiently" },
  rose_voltage: { colors: ["#7C3AED", "#E11D74"], source: "gleam" },
  ocean_breeze: { colors: ["#0077B6", "#48CAE4", "#ADE8F4"], source: "madeGood" },
} as const satisfies Record<string, NameColorPreset>;

export type NameColorPresetId = keyof typeof nameColorPresets;
export const nameColorPresetIds = Object.keys(nameColorPresets) as NameColorPresetId[];

export const nameStylePresets = [
  { id: "afterglow", font: "audiowide", palette: "electric_twilight" },
  { id: "holo_arcade", font: "monoton", palette: "holo_mist" },
  { id: "acid_glitch", font: "rubik_glitch", palette: "acid_bloom" },
  { id: "forest_pixel", font: "press_start_2p", palette: "neon_forest" },
  { id: "lagoon_retro", font: "righteous", palette: "lagoon" },
  { id: "berry_storybook", font: "berkshire_swash", palette: "berry_silk" },
  { id: "violet_pop", font: "lilita_one", palette: "hyper_violet" },
  { id: "pistachio_bubble", font: "fredoka", palette: "pistachio" },
  { id: "sunset_script", font: "pacifico", palette: "sunset_sorbet" },
  { id: "tropical_pop", font: "bangers", palette: "tropical_punch" },
  { id: "aero_chrome", font: "limelight", palette: "aero_wave" },
  { id: "solar_arcade", font: "bungee", palette: "solar_citrus" },
  { id: "velvet_dusk", font: "pirata_one", palette: "plum_ember" },
  { id: "gold_rush", font: "rye", palette: "gilded_bronze" },
  { id: "rose_signal", font: "rubik_moonrocks", palette: "rose_voltage" },
  { id: "ocean_drift", font: "rubik_puddles", palette: "ocean_breeze" },
] as const satisfies readonly { id: string; font: UsernameFont; palette: NameColorPresetId }[];

export function matchesNameColorPreset(paint: UsernamePaint, preset: NameColorPreset): boolean {
  const colors = paint.kind === "solid" ? [paint.color] : paint.kind === "gradient" ? paint.colors : [];
  return colors.length === preset.colors.length && colors.every((color, index) => color.toUpperCase() === preset.colors[index]);
}

/** Palette choices preserve the user's gradient direction and motion. */
export function paintFromNamePreset(preset: Pick<NameColorPreset, "colors">, current: UsernamePaint): UsernamePaint {
  if (preset.colors.length === 1) return { kind: "solid", color: preset.colors[0]! };
  return {
    kind: "gradient", colors: [...preset.colors],
    angle_deg: current.kind === "gradient" ? current.angle_deg : 90,
    animation: current.kind === "gradient" ? { ...current.animation } : { kind: "none" },
  };
}
