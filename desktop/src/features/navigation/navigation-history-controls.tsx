import { ArrowLeft, ArrowRight } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { traverseHistory, useEventNavigation } from "./event-navigation";
import { useNavigationStore } from "./navigation-store";

const HISTORY_BUTTON_CLASS_NAME =
  "text-primary disabled:text-muted-foreground disabled:hover:bg-transparent disabled:hover:text-muted-foreground focus-visible:ring-inset";

export function NavigationHistoryControls() {
  const { t } = useTranslation();
  const back = useRef<HTMLButtonElement>(null);
  const canBack = useNavigationStore(s => s.cursor > 0);
  const canForward = useNavigationStore(s => s.cursor + 1 < s.entries.length);
  const pinJump = useEventNavigation(s => s.request?.status === "ready" && (s.request.focusBack || (!s.request.replay && s.request.origin.pinEventId))
    ? s.request.revision : undefined);
  useEffect(() => {
    if (pinJump !== undefined && canBack && !document.activeElement?.closest("[data-thread-root-id]")) back.current?.focus({ preventScroll: true });
  }, [canBack, pinJump]);
  const backLabel = t("common.actions.back", { defaultValue: "Back" });
  const forwardLabel = t("common.actions.forward", { defaultValue: "Forward" });
  return (
    <div className="flex items-center gap-px overflow-hidden rounded-full">
      <SimpleTooltip content={backLabel}>
        <Button
          ref={back}
          type="button"
          variant="sidebar"
          size="icon-sm"
          aria-label={backLabel}
          className={cn("rounded-l-full rounded-r-none", HISTORY_BUTTON_CLASS_NAME)}
          disabled={!canBack}
          onClick={() => traverseHistory(-1)}
        >
          <ArrowLeft aria-hidden="true" className="size-4" />
        </Button>
      </SimpleTooltip>
      <SimpleTooltip content={forwardLabel}>
        <Button
          type="button"
          variant="sidebar"
          size="icon-sm"
          aria-label={forwardLabel}
          className={cn("rounded-l-none rounded-r-full", HISTORY_BUTTON_CLASS_NAME)}
          disabled={!canForward}
          onClick={() => traverseHistory(1)}
        >
          <ArrowRight aria-hidden="true" className="size-4" />
        </Button>
      </SimpleTooltip>
    </div>
  );
}
