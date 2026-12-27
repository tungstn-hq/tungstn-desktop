import { TriangleAlert, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";
import {
  selectScreenSharePerformanceWarning,
  useNativeMediaRuntimeStore,
} from "../state/native-media-runtime-store";

export interface ScreenSharePerformanceNoticeProps {
  sessionId: string | null;
  isScreenSharing: boolean;
  suppressed?: boolean;
  onOpenSettings: () => void;
}

/**
 * Self-contained voice-stage performance notice subscribing directly to the
 * runtime store so 1s capture telemetry updates never re-render VoiceRoomView.
 */
export function ScreenSharePerformanceNotice({
  sessionId,
  isScreenSharing,
  suppressed = false,
  onOpenSettings,
}: ScreenSharePerformanceNoticeProps) {
  const { t } = useTranslation();
  const warning = useNativeMediaRuntimeStore((state) =>
    isScreenSharing && !suppressed
      ? selectScreenSharePerformanceWarning(state, sessionId)
      : null,
  );
  const dismissWarning = useNativeMediaRuntimeStore(
    (state) => state.dismissScreenSharePerformanceWarning,
  );

  if (!warning) {
    return null;
  }

  const summary = t("voice.screenShare.performance.limited", {
    actualFps: warning.actualFps,
    targetFps: warning.targetFps,
    defaultValue:
      "Stream limited by system performance ({{actualFps}}/{{targetFps}} fps)",
  });
  const hint = t("voice.screenShare.performance.hint", {
    defaultValue:
      "Your device cannot sustain the configured frame rate. Try lowering resolution or frame rate in stream settings.",
  });
  const settingsLabel = t("voice.screenShare.performance.settings", {
    defaultValue: "Settings",
  });
  const dismissLabel = t("voice.screenShare.performance.dismiss", {
    defaultValue: "Dismiss notice",
  });

  return (
    <div className="pointer-events-none absolute inset-x-3 top-14 z-20 flex justify-center">
      <div
        data-slot="screen-share-performance-notice"
        role="status"
        aria-live="polite"
        className="pointer-events-auto inline-flex max-w-full flex-wrap items-center justify-center gap-x-2 gap-y-1 rounded-xl border border-[oklch(from_var(--color-warning)_calc(l*0.72)_c_h/0.35)] bg-background/90 px-3 py-1.5 text-xs font-medium text-foreground shadow-lg backdrop-blur motion-reduce:transition-none dark:border-warning/30"
      >
        <div className="flex min-w-0 items-center gap-2">
          <TriangleAlert
            className="h-3.5 w-3.5 shrink-0 text-[oklch(from_var(--color-warning)_calc(l*0.68)_c_h)] dark:text-warning"
            aria-hidden="true"
          />
          <SimpleTooltip content={hint} side="bottom">
            <span className="min-w-0 wrap-anywhere leading-snug">
              {summary}
            </span>
          </SimpleTooltip>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <SimpleTooltip content={hint} side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={onOpenSettings}
              className="shrink-0 text-[oklch(from_var(--color-warning)_calc(l*0.68)_c_h)] hover:bg-warning/15 hover:text-[oklch(from_var(--color-warning)_calc(l*0.62)_c_h)] dark:text-warning dark:hover:bg-warning/15 dark:hover:text-warning"
            >
              {settingsLabel}
            </Button>
          </SimpleTooltip>
          <SimpleTooltip content={dismissLabel} side="bottom">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={dismissWarning}
              aria-label={dismissLabel}
              className="shrink-0 text-muted-foreground hover:text-foreground"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </Button>
          </SimpleTooltip>
        </div>
      </div>
    </div>
  );
}
