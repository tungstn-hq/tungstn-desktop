import { useTranslation } from "react-i18next";
import { StyledUserName } from "@/features/profile";
import type { UsernameFont, UsernamePaint } from "@/generated/bindings";
import { paintFromNamePreset, type NameColorPreset } from "../model/name-style-presets";

export function useNamePresetLabels() {
  const { t } = useTranslation();
  return {
    acid_green: t("settings.account.nameStyle.presets.acidGreen", { defaultValue: "Acid green" }),
    hyper_violet: t("settings.account.nameStyle.presets.hyperViolet", { defaultValue: "Hyper-violet" }),
    pistachio: t("settings.account.nameStyle.presets.pistachio", { defaultValue: "Pistachio" }),
    aqua_mist: t("settings.account.nameStyle.presets.aquaMist", { defaultValue: "Aqua mist" }),
    mulberry: t("settings.account.nameStyle.presets.mulberry", { defaultValue: "Mulberry" }),
    faded_sky: t("settings.account.nameStyle.presets.fadedSky", { defaultValue: "Faded sky" }),
    electric_twilight: t("settings.account.nameStyle.presets.electricTwilight", { defaultValue: "Electric twilight" }),
    neon_forest: t("settings.account.nameStyle.presets.neonForest", { defaultValue: "Neon forest" }),
    acid_bloom: t("settings.account.nameStyle.presets.acidBloom", { defaultValue: "Acid bloom" }),
    holo_mist: t("settings.account.nameStyle.presets.holoMist", { defaultValue: "Holo mist" }),
    lagoon: t("settings.account.nameStyle.presets.lagoon", { defaultValue: "Lagoon" }),
    berry_silk: t("settings.account.nameStyle.presets.berrySilk", { defaultValue: "Berry silk" }),
    afterglow: t("settings.account.nameStyle.presets.afterglow", { defaultValue: "Afterglow" }),
    holo_arcade: t("settings.account.nameStyle.presets.holoArcade", { defaultValue: "Holo arcade" }),
    acid_glitch: t("settings.account.nameStyle.presets.acidGlitch", { defaultValue: "Acid glitch" }),
    forest_pixel: t("settings.account.nameStyle.presets.forestPixel", { defaultValue: "Forest pixel" }),
    lagoon_retro: t("settings.account.nameStyle.presets.lagoonRetro", { defaultValue: "Lagoon retro" }),
    berry_storybook: t("settings.account.nameStyle.presets.berryStorybook", { defaultValue: "Berry storybook" }),
    violet_pop: t("settings.account.nameStyle.presets.violetPop", { defaultValue: "Violet pop" }),
    pistachio_bubble: t("settings.account.nameStyle.presets.pistachioBubble", { defaultValue: "Pistachio bubble" }),
    sunset_sorbet: t("settings.account.nameStyle.presets.sunsetSorbet", { defaultValue: "Sunset sorbet" }),
    tropical_punch: t("settings.account.nameStyle.presets.tropicalPunch", { defaultValue: "Tropical punch" }),
    aero_wave: t("settings.account.nameStyle.presets.aeroWave", { defaultValue: "Aero wave" }),
    solar_citrus: t("settings.account.nameStyle.presets.solarCitrus", { defaultValue: "Solar citrus" }),
    plum_ember: t("settings.account.nameStyle.presets.plumEmber", { defaultValue: "Plum ember" }),
    gilded_bronze: t("settings.account.nameStyle.presets.gildedBronze", { defaultValue: "Gilded bronze" }),
    rose_voltage: t("settings.account.nameStyle.presets.roseVoltage", { defaultValue: "Rose voltage" }),
    ocean_breeze: t("settings.account.nameStyle.presets.oceanBreeze", { defaultValue: "Ocean breeze" }),
    sunset_script: t("settings.account.nameStyle.presets.sunsetScript", { defaultValue: "Sunset script" }),
    tropical_pop: t("settings.account.nameStyle.presets.tropicalPop", { defaultValue: "Tropical pop" }),
    aero_chrome: t("settings.account.nameStyle.presets.aeroChrome", { defaultValue: "Aero chrome" }),
    solar_arcade: t("settings.account.nameStyle.presets.solarArcade", { defaultValue: "Solar arcade" }),
    velvet_dusk: t("settings.account.nameStyle.presets.velvetDusk", { defaultValue: "Velvet dusk" }),
    gold_rush: t("settings.account.nameStyle.presets.goldRush", { defaultValue: "Gold rush" }),
    rose_signal: t("settings.account.nameStyle.presets.roseSignal", { defaultValue: "Rose signal" }),
    ocean_drift: t("settings.account.nameStyle.presets.oceanDrift", { defaultValue: "Ocean drift" }),
  };
}

export function NamePresetOption({ name, label, font, preset, currentPaint }: { name: string; label: string; font: UsernameFont; preset: NameColorPreset; currentPaint: UsernamePaint }) {
  return <span className="flex min-w-0 flex-1 items-center justify-between gap-3">
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="min-w-0 text-base leading-7"><StyledUserName text={name} style={{ version: 1, font, paint: paintFromNamePreset(preset, currentPaint) }} surface="popover" authoring /></span>
      <span className="truncate text-xs text-muted-foreground">{label}</span>
    </span>
    <span className="flex shrink-0 -space-x-1" aria-hidden="true">
      {preset.colors.map((color, index) => <span key={index} className="size-3 rounded-full border border-popover" style={{ backgroundColor: color }} />)}
    </span>
  </span>;
}
