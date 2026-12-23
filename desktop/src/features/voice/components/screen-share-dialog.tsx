import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { StatusPanel } from "@/components/ui/status-panel";
import { cn } from "@/lib/utils";
import type { ScreenShareOptions } from "../state/voice-store";
import { NativeScreenShareAudioSection } from "./native-screen-share-audio-section";
import {
  ScreenShareAudioSection,
  ScreenShareSourceSection,
} from "./screen-share-dialog-sections";
import { useScreenShareDialogController } from "./screen-share-dialog-state";

interface ScreenShareDialogProps {
  open: boolean;
  nativeCapture?: boolean;
  nativeSessionId?: string;
  isScreenSharing?: boolean;
  onOpenChange: (open: boolean) => void;
  onStart: (options: ScreenShareOptions, signal: AbortSignal) => Promise<void>;
}

export function ScreenShareDialog({
  open,
  nativeCapture = false,
  nativeSessionId,
  isScreenSharing = false,
  onOpenChange,
  onStart,
}: ScreenShareDialogProps) {
  const { t } = useTranslation();
  const controller = useScreenShareDialogController({
    open,
    nativeCapture,
    nativeSessionId,
    isScreenSharing,
    onOpenChange,
    onStart,
  });
  if (controller.suppressDialog) {
    if (open && controller.usesTrustedNativePickerWindow && controller.trustedNativePickerVisible) {
      return (
        <div
          aria-hidden="true"
          data-slot="windows-screen-share-backdrop"
          className="pointer-events-none fixed inset-0 z-50 bg-black/50 backdrop-blur-sm animate-in fade-in-0 duration-200 motion-reduce:animate-none"
        />
      );
    }
    return null;
  }
  const hasSourcePicker = controller.screenCapturePlatform?.usesCustomSourcePicker;

  return (
    <Dialog open={open} onOpenChange={controller.handleOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        className={cn(
          "flex max-h-[calc(100dvh-2rem)] w-[calc(100vw-2rem)] flex-col overflow-hidden p-0",
          hasSourcePicker ? "h-[calc(100dvh-2rem)] max-h-[56rem] max-w-7xl lg:h-[85dvh]" : "max-w-lg",
        )}
      >
        <DialogHeader className="mb-0 shrink-0 pb-0 pl-6 pr-12 pt-6">
          <DialogTitle className="text-2xl font-semibold">
            {t("voice.screenShare.title", { defaultValue: "Share screen" })}
          </DialogTitle>
        </DialogHeader>

        <div className={cn(
          "min-h-0 px-6 py-6",
          hasSourcePicker
            ? "grid flex-1 grid-rows-[minmax(0,1fr)_auto] gap-6 sm:grid-cols-[minmax(0,1fr)_14rem] sm:grid-rows-1 lg:grid-cols-[minmax(0,1fr)_20rem]"
            : "overflow-y-auto",
        )}>
          <ScreenShareSourceSection controller={controller} />
          <div className={cn(
            "min-h-0 space-y-4 overflow-y-auto",
            hasSourcePicker && "max-h-[30dvh] sm:max-h-none sm:border-l sm:border-border/70 sm:pl-6",
          )}>
            {controller.nativeSystemPicker && (
              <StatusPanel>
                {t("voice.screenShare.nativePickerHint", {
                  defaultValue:
                    "Your desktop system picker will open after you choose optional system or application audio.",
                })}
              </StatusPanel>
            )}
            {controller.nativeAudioSupported && <NativeScreenShareAudioSection controller={controller} />}
            {controller.nativeCapture && !controller.nativeAudioSupported && !controller.isLoadingCapturePlatform && (
              <StatusPanel>
                {t("voice.screenShare.nativeVideoOnlyHint", {
                  defaultValue: "Video only. Source audio is not supported by this native capture backend yet. Your microphone is unaffected.",
                })}
              </StatusPanel>
            )}
            {!controller.nativeCapture && <ScreenShareAudioSection controller={controller} />}
            {controller.error && (
              <StatusPanel variant="error">{controller.error}</StatusPanel>
            )}
          </div>
        </div>

        <DialogFooter variant="separated" className="shrink-0 flex-row justify-end">
          <Button
            type="button"
            variant="ghost"
            disabled={controller.isStarting && !nativeCapture}
            onClick={() => controller.handleOpenChange(false)}
          >
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </Button>
          <Button
            type="button"
            disabled={!controller.canStart}
            aria-busy={controller.isStarting}
            onClick={() => void controller.start()}
          >
            {controller.isStarting
              ? t("voice.screenShare.status.starting", { defaultValue: "Starting screen share..." })
              : t("voice.screenShare.title", { defaultValue: "Share screen" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
