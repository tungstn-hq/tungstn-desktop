import { useEffect, useState } from "react";
import { Clipboard } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { SettingsFieldRow } from "@/shared/settings-shell";

export function useObjectUrl(file: File | null): string | null {
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!file) {
      setUrl(null);
      return;
    }

    const nextUrl = URL.createObjectURL(file);
    setUrl(nextUrl);
    return () => URL.revokeObjectURL(nextUrl);
  }, [file]);

  return url;
}

export function LoadingNotice() {
  const { t } = useTranslation();
  return (
    <p className="text-sm text-muted-foreground">
      {t("spaceSettings.loading", { defaultValue: "Loading space settings..." })}
    </p>
  );
}

export function ErrorNotice({ message }: { message: string }) {
  return (
    <div className="mb-4 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
      {message}
    </div>
  );
}

export function SpaceFact({
  label,
  value,
  wide = false,
}: {
  label: string;
  value: string;
  wide?: boolean;
}) {
  return (
    <SettingsFieldRow className={cn(wide && "sm:col-span-2")}>
      <dt className="text-xs uppercase tracking-widest text-muted-foreground">{label}</dt>
      <dd className="mt-1 break-all text-sm font-medium text-foreground">{value}</dd>
    </SettingsFieldRow>
  );
}

export function SpaceFactRow({
  label,
  value,
  onCopy,
  copied = false,
  copiedLabel,
}: {
  label: string;
  value: string;
  onCopy?: () => void;
  copied?: boolean;
  copiedLabel?: string;
}) {
  return (
    <SettingsFieldRow className="flex items-start justify-between gap-4">
      <div className="min-w-0">
        <div className="text-sm font-medium text-foreground">{label}</div>
        <div className="mt-1 break-all text-sm text-muted-foreground">{value}</div>
      </div>
      {onCopy && (
        <Tooltip open={copied}>
          <TooltipTrigger asChild>
            <Button type="button" size="icon" variant="ghost" onClick={onCopy} aria-label={`Copy ${label}`}>
              <Clipboard className="h-4 w-4" />
            </Button>
          </TooltipTrigger>
          <TooltipContent>{copiedLabel}</TooltipContent>
        </Tooltip>
      )}
    </SettingsFieldRow>
  );
}
