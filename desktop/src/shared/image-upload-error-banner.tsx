import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

interface ImageUploadErrorBannerProps {
  error: string | null;
  canSendAnyway?: boolean;
  disabled?: boolean;
  onSendAnyway?: () => void;
  className?: string;
}

export function ImageUploadErrorBanner({
  error,
  canSendAnyway = false,
  disabled = false,
  onSendAnyway,
  className = "rounded-lg bg-destructive/10 px-4 py-3 text-sm text-destructive",
}: ImageUploadErrorBannerProps) {
  const { t } = useTranslation();
  if (!error) return null;
  return (
    <div
      role="alert"
      className={`flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 ${className}`}
    >
      <span className="wrap-anywhere">{error}</span>
      {canSendAnyway && onSendAnyway && (
        <Button
          type="button"
          variant="link"
          size="inline"
          disabled={disabled}
          className="shrink-0 font-medium text-destructive"
          onClick={onSendAnyway}
        >
          {t("uploads.images.sendAnyway", { defaultValue: "Send anyway" })}
        </Button>
      )}
    </div>
  );
}
