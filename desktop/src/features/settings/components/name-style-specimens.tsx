import { useTranslation } from "react-i18next";
import { useId } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { buildUsernamePresentation, StyledUserName } from "@/features/profile";
import type { UsernameFont, UsernameStyle } from "@/generated/bindings";

export function NameStyleSpecimens({ name, draft, disabled, onFont }: { name: string; draft: UsernameStyle; disabled: boolean; onFont: (font: UsernameFont) => void }) {
  const { t } = useTranslation();
  const fontId = useId();
  const fonts: { id: UsernameFont; family: string; label: string }[] = [
    { id: "default", family: t("settings.account.nameStyle.default", { defaultValue: "Default" }), label: t("settings.account.nameStyle.familiar", { defaultValue: "Familiar" }) },
    { id: "bungee", family: "Bungee", label: t("settings.account.nameStyle.arcade", { defaultValue: "Arcade" }) },
    { id: "bangers", family: "Bangers", label: t("settings.account.nameStyle.comic", { defaultValue: "Comic" }) },
    { id: "press_start_2p", family: "Pixelify Sans", label: t("settings.account.nameStyle.pixel", { defaultValue: "Pixel" }) },
    { id: "rubik_glitch", family: "Rubik Glitch", label: t("settings.account.nameStyle.glitch", { defaultValue: "Glitch" }) },
    { id: "rubik_wet_paint", family: "Rubik Wet Paint", label: t("settings.account.nameStyle.graffiti", { defaultValue: "Graffiti" }) },
    { id: "creepster", family: "Creepster", label: t("settings.account.nameStyle.horror", { defaultValue: "Horror" }) },
    { id: "pirata_one", family: "Pirata One", label: t("settings.account.nameStyle.gothic", { defaultValue: "Gothic" }) },
    { id: "pacifico", family: "Pacifico", label: t("settings.account.nameStyle.surf", { defaultValue: "Surf" }) },
    { id: "audiowide", family: "Audiowide", label: t("settings.account.nameStyle.futuristic", { defaultValue: "Futuristic" }) },
    { id: "righteous", family: "Righteous", label: t("settings.account.nameStyle.retro", { defaultValue: "Retro" }) },
    { id: "kalam", family: "Kalam", label: t("settings.account.nameStyle.handwritten", { defaultValue: "Handwritten" }) },
    { id: "rye", family: "Rye", label: t("settings.account.nameStyle.western", { defaultValue: "Western" }) },
    { id: "berkshire_swash", family: "Berkshire Swash", label: t("settings.account.nameStyle.storybook", { defaultValue: "Storybook" }) },
    { id: "fredoka", family: "Fredoka", label: t("settings.account.nameStyle.bubble", { defaultValue: "Bubble" }) },
    { id: "monoton", family: "Monoton", label: t("settings.account.nameStyle.neon", { defaultValue: "Neon" }) },
    { id: "limelight", family: "Limelight", label: t("settings.account.nameStyle.artDeco", { defaultValue: "Art Deco" }) },
    { id: "lilita_one", family: "Lilita One", label: t("settings.account.nameStyle.cartoon", { defaultValue: "Cartoon" }) },
    { id: "rubik_puddles", family: "Rubik Puddles", label: t("settings.account.nameStyle.doodle", { defaultValue: "Doodle" }) },
    { id: "rubik_moonrocks", family: "Rubik Moonrocks", label: t("settings.account.nameStyle.moonrocks", { defaultValue: "Moon rocks" }) },
  ];
  const selected = fonts.find((font) => font.id === draft.font) ?? fonts[0]!;
  return <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
    <div className="min-w-0">
      <label htmlFor={fontId} className="text-sm font-medium">{t("settings.account.nameStyle.font", { defaultValue: "Font" })}</label>
    </div>
    <Select value={draft.font} disabled={disabled} onValueChange={(value) => {
      const font = fonts.find((option) => option.id === value);
      if (font) onFont(font.id);
    }}>
      <SelectTrigger id={fontId} className="w-full text-left sm:w-72 *:data-[slot=select-value]:overflow-visible [&_[data-slot=select-value]]:min-w-0 [&_[data-slot=select-value]]:flex-1">
        <SelectValue><StyledUserName text={selected.family} style={{ version: 1, font: selected.id, paint: { kind: "default" } }} surface="popover" authoring /></SelectValue>
      </SelectTrigger>
      <SelectContent className="max-h-[min(20rem,var(--radix-select-content-available-height))]">
        {fonts.map((font) => <SelectItem key={font.id} value={font.id} textValue={`${font.family} ${font.label}`} className="py-2 [&>span:last-child]:min-w-0 [&>span:last-child]:flex-1">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="min-w-0 text-base leading-7"><StyledUserName text={name} style={{ version: 1, font: font.id, paint: { kind: "default" } }} surface="popover" authoring /></span>
            <span className="truncate text-xs text-muted-foreground">{font.family} · {font.label}</span>
          </span>
        </SelectItem>)}
      </SelectContent>
    </Select>
  </div>;
}

export function NameStylePreviews({ name, userId, draft }: { name: string; userId: string; draft: UsernameStyle }) {
  const { t } = useTranslation();
  return <div className="space-y-3">
    <p className="text-sm font-medium">{t("settings.account.nameStyle.preview", { defaultValue: "Preview" })}</p>
    <p className="truncate text-xs text-muted-foreground" title={userId}>{userId}</p>
    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-1">
      {(["light", "dark"] as const).map((theme) => {
        const backgrounds = theme === "light" ? ["#FFFFFF"] : ["#17171A"];
        const presentation = buildUsernamePresentation(draft, { show: true, animate: false, forcedColors: false, linearGradients: true, backgrounds, compact: false });
        return <div key={theme} className={theme === "light" ? "min-w-0 space-y-3 rounded-md border border-black/10 bg-white p-4 text-black" : "min-w-0 space-y-3 rounded-md border border-white/10 bg-[#17171a] p-4 text-white"}>
        <p className="text-xs">{theme === "light" ? t("settings.account.nameStyle.light", { defaultValue: "Light surface" }) : t("settings.account.nameStyle.dark", { defaultValue: "Dark surface" })}</p>
        <div className="min-w-0 text-sm font-bold leading-5"><StyledUserName text={name} style={draft} surface="timeline" authoring backgrounds={backgrounds} /> <span className="font-normal">12:34</span></div>
        <div className="min-w-0 text-base font-semibold leading-6"><StyledUserName text={name} style={draft} surface="popover" authoring backgrounds={backgrounds} /></div>
        <div className="min-w-0 text-xs leading-5"><StyledUserName text={name} style={draft} surface="compact" authoring backgrounds={backgrounds} /></div>
        {presentation.paintAdjusted && <p className="text-xs">{t("settings.account.nameStyle.colorsAdjusted", { defaultValue: "Colors adjusted for readability on this background." })}</p>}
      </div>;
      })}
    </div>
    {draft.hover && <p className="text-xs text-muted-foreground">{t("settings.account.nameStyle.previewHover", { defaultValue: "Hover over a name to try the effect." })}</p>}
    <p className="text-xs text-muted-foreground">{t("settings.account.nameStyle.readability", { defaultValue: "Chat, profile, and compact sizes. Colors adapt to the background; viewer preferences may affect motion." })}</p>
  </div>;
}
