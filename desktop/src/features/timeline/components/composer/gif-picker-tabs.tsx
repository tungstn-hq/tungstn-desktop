import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

export type GifPickerTab = "gif" | "stickers";

export function GifPickerTabs({
  activeTab,
  onChange,
}: {
  activeTab: GifPickerTab;
  onChange: (tab: GifPickerTab) => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="grid grid-cols-2 rounded-lg bg-muted/60 p-1">
      <Button
        type="button"
        variant={activeTab === "gif" ? "secondary" : "ghost"}
        aria-pressed={activeTab === "gif"}
        onClick={() => onChange("gif")}
        className={`h-auto rounded-md px-3 py-1.5 text-xs font-semibold tracking-wide transition-none ${
          activeTab === "gif"
            ? "ring-1 ring-border"
            : "text-muted-foreground"
        }`}
      >
        {t("timeline.gifPicker.tabs.gif", { defaultValue: "GIF" })}
      </Button>
      <Button
        type="button"
        variant={activeTab === "stickers" ? "secondary" : "ghost"}
        aria-pressed={activeTab === "stickers"}
        onClick={() => onChange("stickers")}
        className={`h-auto rounded-md px-3 py-1.5 text-xs font-semibold tracking-wide transition-none ${
          activeTab === "stickers"
            ? "ring-1 ring-border"
            : "text-muted-foreground"
        }`}
      >
        {t("timeline.gifPicker.tabs.stickers", { defaultValue: "STICKERS" })}
      </Button>
    </div>
  );
}
