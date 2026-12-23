import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";
import type { UntrustedPickerOriginSummary } from "./gif-picker-origin-policy";

interface GifPickerUntrustedBannerProps {
  origins: readonly UntrustedPickerOriginSummary[];
  canTrustOrigins: boolean;
  onTrustOrigin: (origin: string) => void;
  compact?: boolean;
}

export function GifPickerUntrustedBanner({
  origins,
  canTrustOrigins,
  onTrustOrigin,
  compact = false,
}: GifPickerUntrustedBannerProps) {
  const { t } = useTranslation();

  if (origins.length === 0) return null;

  return (
    <div
      data-gif-untrusted-banner="true"
      className={compact
        ? "flex flex-wrap items-center gap-1.5 border-b border-border/60 bg-muted/40 px-3 py-1.5 text-xs"
        : "mb-1.5 rounded-md border border-border/70 bg-muted/40 px-2 py-1.5 text-xs"}
    >
      <SimpleTooltip
        content={t("timeline.gifPicker.untrustedOrigins.tooltip", {
          defaultValue: "Previews from hosts other than your search endpoint stay blocked until allowed so third-party hosts do not see your IP.",
        })}
      >
        <span className="font-medium text-muted-foreground">
          {t("timeline.gifPicker.untrustedOrigins.banner", {
            defaultValue: "External preview hosts blocked",
          })}
        </span>
      </SimpleTooltip>
      <div className={compact ? "flex flex-wrap items-center gap-1" : "mt-1 flex max-h-16 flex-wrap items-center gap-1 overflow-y-auto"}>
        {origins.map((entry) => (
          <SimpleTooltip
            key={entry.origin}
            content={t("timeline.gifPicker.untrustedOrigins.allowHostTooltip", {
              defaultValue: "Always load external images from {{origin}}",
              origin: entry.origin,
            })}
          >
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canTrustOrigins}
              onMouseDown={compact ? (event) => event.preventDefault() : undefined}
              onClick={() => onTrustOrigin(entry.origin)}
              aria-label={t("timeline.gifPicker.untrustedOrigins.allowHostAria", {
                defaultValue: "Always load images from {{origin}}",
                origin: entry.origin,
              })}
              className="h-6 max-w-full px-2 text-xs font-normal"
            >
              <span className="mr-1 text-muted-foreground">
                {t("timeline.gifPicker.untrustedOrigins.allowPrefix", { defaultValue: "Allow" })}
              </span>
              <span className="truncate font-mono">{entry.host}</span>
              <span className="ml-1 text-muted-foreground">({entry.count})</span>
            </Button>
          </SimpleTooltip>
        ))}
      </div>
    </div>
  );
}
