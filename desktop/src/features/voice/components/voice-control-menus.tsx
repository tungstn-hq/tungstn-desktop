import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from "react";
import {
  ChevronDown,
  Eye,
  EyeOff,
  Headphones,
  Loader2,
  Mic,
  Settings,
  SlidersHorizontal,
  Square,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, type ButtonProps } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { preferenceKeys, usePreference } from "@/hooks/use-preference";
import { useAudioDeviceInventory } from "@/hooks/use-audio-devices";
import { cn } from "@/lib/utils";
import {
  SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  normalizeAudioDevicePreference,
} from "@/shared/audio-device-service";
import { useVoiceStore } from "../state/voice-store";

interface ActiveStreamControlMenuProps {
  trigger: ReactElement;
  changeSettingsLabel: string;
  stopLabel: string;
  onChangeSettings: () => void;
  onStop: () => void;
  showLocalPreviewToggle?: boolean;
  isLocalPreviewPaused?: boolean;
  onToggleLocalPreview?: () => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  align?: "start" | "center" | "end";
  contentClassName?: string;
}

export function ActiveStreamControlMenu({
  trigger,
  changeSettingsLabel,
  stopLabel,
  onChangeSettings,
  onStop,
  showLocalPreviewToggle = true,
  isLocalPreviewPaused,
  onToggleLocalPreview,
  open,
  onOpenChange,
  onCloseAutoFocus,
  align = "center",
  contentClassName,
}: ActiveStreamControlMenuProps) {
  const { t } = useTranslation();
  const isOpenRef = useRef(open ?? false);
  useLayoutEffect(() => {
    if (open !== undefined) {
      isOpenRef.current = open;
    }
  }, [open]);
  useEffect(() => () => {
    isOpenRef.current = false;
  }, []);

  const storeLocalPreviewPaused = useVoiceStore((state) => state.isLocalPreviewPaused);
  const setStoreLocalPreviewPaused = useVoiceStore((state) => state.setLocalPreviewPaused);
  const localPreviewPaused = isLocalPreviewPaused ?? storeLocalPreviewPaused;
  const handleToggleLocalPreview = onToggleLocalPreview ?? (() => {
    setStoreLocalPreviewPaused(!localPreviewPaused);
  });
  const handleOpenChange = (nextOpen: boolean) => {
    if (open === undefined) {
      isOpenRef.current = nextOpen;
    }
    onOpenChange?.(nextOpen);
  };
  const handleCloseAutoFocus = (event: Event) => {
    // Radix FocusScope restores focus asynchronously on setTimeout(..., 0).
    // If this non-modal menu was reopened before that timer fires, moving
    // focus back to the trigger triggers focusOutside and dismisses it.
    if (isOpenRef.current) {
      event.preventDefault();
      return;
    }
    onCloseAutoFocus?.(event);
  };

  return (
    <DropdownMenu modal={false} open={open} onOpenChange={handleOpenChange}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent
        side="top"
        align={align}
        sideOffset={8}
        collisionPadding={8}
        className={cn("w-56", contentClassName)}
        onCloseAutoFocus={handleCloseAutoFocus}
      >
        <DropdownMenuItem className="gap-2" onSelect={onChangeSettings}>
          <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
          {changeSettingsLabel}
        </DropdownMenuItem>
        {showLocalPreviewToggle && (
          <DropdownMenuItem className="gap-2" onSelect={handleToggleLocalPreview}>
            {localPreviewPaused ? (
              <Eye className="h-4 w-4" aria-hidden="true" />
            ) : (
              <EyeOff className="h-4 w-4" aria-hidden="true" />
            )}
            {localPreviewPaused
              ? t("voice.controls.showLocalPreview", {
                defaultValue: "Show local preview",
              })
              : t("voice.controls.pauseLocalPreview", {
                defaultValue: "Pause local preview",
              })}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          variant="destructive"
          className="gap-2"
          onSelect={onStop}
        >
          <Square className="h-4 w-4" aria-hidden="true" />
          {stopLabel}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

interface VoiceAudioDeviceMenuProps {
  deviceType: "input" | "output";
  variant?: ButtonProps["variant"];
  onOpenSettings: () => void;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  contentClassName?: string;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  sideOffset?: number;
}

export function VoiceAudioDeviceMenu({
  deviceType,
  variant = "ghost",
  onOpenSettings,
  onOpenChange,
  className,
  contentClassName,
  side = "top",
  align = "start",
  sideOffset = 8,
}: VoiceAudioDeviceMenuProps) {
  const { t } = useTranslation();
  const selectedDevice = usePreference<string>(
    deviceType === "input"
      ? preferenceKeys.audioInputDeviceId
      : preferenceKeys.audioOutputDeviceId,
    SYSTEM_DEFAULT_AUDIO_DEVICE_ID,
  );
  const audioDevices = useAudioDeviceInventory();
  const [open, setOpen] = useState(false);
  const devices = deviceType === "input"
    ? audioDevices.inputs
    : audioDevices.outputs;
  const DeviceIcon = deviceType === "input" ? Mic : Headphones;
  const deviceLabel = deviceType === "input"
    ? t("voice.devices.input", { defaultValue: "Input Device" })
    : t("voice.devices.output", { defaultValue: "Output Device" });
  const openMenuLabel = deviceType === "input"
    ? t("voice.devices.openInputMenu", {
      defaultValue: "Choose input device",
    })
    : t("voice.devices.openOutputMenu", {
      defaultValue: "Choose output device",
    });

  return (
    <DropdownMenu
      modal={false}
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        onOpenChange?.(nextOpen);
        if (nextOpen) void audioDevices.refresh();
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant={variant}
          size="icon"
          aria-label={openMenuLabel}
          className={cn("shrink-0 rounded-l-none focus-visible:ring-inset", className)}
        >
          {audioDevices.isLoading ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <ChevronDown
              className={cn(
                "h-4 w-4 transition-transform",
                open && "rotate-180",
              )}
              aria-hidden="true"
            />
          )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side={side}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={8}
        className={cn("w-52", contentClassName)}
      >
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2">
            <DeviceIcon className="h-4 w-4" aria-hidden="true" />
            {deviceLabel}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="w-64">
            <DropdownMenuRadioGroup
              value={normalizeAudioDevicePreference(selectedDevice.value)}
              onValueChange={(deviceId) => {
                void selectedDevice.setValue(deviceId);
              }}
            >
              {devices.map((device) => (
                <DropdownMenuRadioItem
                  key={`${deviceType}:${device.deviceId}`}
                  value={device.deviceId}
                >
                  <span className="truncate">{device.label}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>

        {!audioDevices.hasDeviceLabels && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              disabled={audioDevices.isRequestingPermission}
              className="gap-2"
              onSelect={() => {
                void audioDevices.requestPermission();
              }}
            >
              {audioDevices.isRequestingPermission ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Mic className="h-4 w-4" aria-hidden="true" />
              )}
              {t("voice.devices.allowAccess", {
                defaultValue: "Show available devices",
              })}
            </DropdownMenuItem>
          </>
        )}

        <DropdownMenuSeparator />
        <DropdownMenuItem
          className="gap-2"
          onSelect={onOpenSettings}
        >
          <Settings className="h-4 w-4" aria-hidden="true" />
          {t("voice.devices.settings", { defaultValue: "Voice & Video Settings" })}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
