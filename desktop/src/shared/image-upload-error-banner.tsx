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
      className={`flex flex-wrap items-center justify-between gap-2 ${className}`}
    >
      <span className="wrap-anywhere">{error}</span>
      {canSendAnyway && onSendAnyway && (
        <Button
          type="button"
          variant="destructive-outline"
          size="sm"
          disabled={disabled}
          onClick={onSendAnyway}
        >
          {t("uploads.images.sendAnyway", { defaultValue: "Send anyway" })}
        </Button>
      )}
    </div>
  );
}
