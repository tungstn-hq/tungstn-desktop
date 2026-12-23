import type { DraftReply } from "@/core/platform/local-drafts";
import { CornerUpLeft, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";

interface ComposerReplyBannerProps {
  replyingTo: Omit<DraftReply, "remote_event_id">;
  onClearReply?: () => void;
}

export function ComposerReplyBanner({ replyingTo, onClearReply }: ComposerReplyBannerProps) {
  const { t } = useTranslation();

  return (
    <div className="mb-1.5 flex items-center gap-2 rounded-lg border border-border bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground">
      <CornerUpLeft className="size-2.75 shrink-0 text-primary/70" aria-hidden="true" />
      <div className="flex min-h-6 min-w-0 flex-1 items-center">
        <span className="truncate">
          {t("timeline.composer.replyingTo", { defaultValue: "Replying to" })}{" "}
          <span className="font-medium text-foreground">
            {replyingTo.sender_name || replyingTo.sender_id}
          </span>
        </span>
      </div>
      {onClearReply && <SimpleTooltip content={t("timeline.composer.actions.cancelReply", { defaultValue: "Cancel reply" })}>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          onClick={onClearReply}
          className="shrink-0 text-muted-foreground"
          aria-label={t("timeline.composer.actions.cancelReply", { defaultValue: "Cancel reply" })}
        >
          <X className="size-3" aria-hidden="true" />
        </Button>
      </SimpleTooltip>}
    </div>
  );
}
