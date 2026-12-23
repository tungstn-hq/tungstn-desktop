import { ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

function localPart(mxid: string): string {
  return mxid.match(/^@([^:]+):/)?.[1] ?? mxid;
}

export function IncomingVerificationToast({
  otherUserId,
  pending,
  error,
  canAccept,
  onAccept,
  onDecline,
}: {
  otherUserId: string;
  pending: boolean;
  error: string | null;
  canAccept: boolean;
  onAccept: () => void;
  onDecline: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="relative flex w-[min(420px,calc(100vw-2rem))] items-start gap-3 overflow-hidden rounded-lg border border-primary/40 bg-popover p-4 pl-5 text-popover-foreground shadow-2xl">
      <div className="absolute inset-y-0 left-0 w-1 bg-primary" aria-hidden="true" />
      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
        <ShieldCheck className="h-5 w-5" aria-hidden="true" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-semibold">{localPart(otherUserId)}</p>
        <p className="text-xs text-muted-foreground">
          {t("verification.incoming.description", {
            defaultValue: "wants to verify with you",
          })}
        </p>
        {!canAccept && (
          <p className="mt-1 text-xs text-destructive">
            {t("verification.incoming.sasUnsupported", {
              defaultValue: "The other client does not offer SAS verification.",
            })}
          </p>
        )}
        {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
        <div className="mt-3 flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending}
            onClick={onDecline}
          >
            {t("verification.incoming.actions.decline", { defaultValue: "Decline" })}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={pending || !canAccept}
            onClick={onAccept}
          >
            {t("verification.incoming.actions.accept", { defaultValue: "Accept" })}
          </Button>
        </div>
      </div>
    </div>
  );
}
