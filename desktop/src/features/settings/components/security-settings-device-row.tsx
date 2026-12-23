import type { DeviceInfo } from "@/core/types";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  CheckCircle2,
  Globe,
  Monitor,
  Smartphone,
  LogOut,
  XCircle,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { SimpleTooltip } from "@/components/ui/tooltip";

interface SecuritySettingsDeviceRowProps {
  device: DeviceInfo;
  onVerify: () => void;
  onDelete: () => void;
  disabled: boolean;
}

export function SecuritySettingsDeviceRow({
  device,
  onVerify,
  onDelete,
  disabled,
}: SecuritySettingsDeviceRowProps) {
  const { t } = useTranslation();
  const DeviceIcon = getDeviceIcon(device.display_name);
  const name = device.display_name || device.device_id;
  const signOutLabel = t("settings.security.devices.signOutNamed", { defaultValue: "Sign out {{device}}", device: name });
  const isVerified = device.verification_state === "verified";
  const isUnverified = device.verification_state === "unverified";

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-3 px-5 py-3.5">
      <div
        className={cn(
          "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg",
          isVerified
            ? "bg-success/10 text-success"
            : isUnverified
              ? "bg-destructive/10 text-destructive"
              : "bg-muted text-muted-foreground",
        )}
      >
        <DeviceIcon className="h-5 w-5" />
      </div>

      <div className="min-w-0 flex-1 basis-52 overflow-hidden">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">
            {name}
          </span>
          {device.is_current && (
            <span className="shrink-0 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
              {t("settings.security.devices.thisDeviceBadge", { defaultValue: "This device" })}
            </span>
          )}
        </div>
        <p className="flex items-center gap-1 text-xs text-muted-foreground">
          {isVerified ? <CheckCircle2 aria-hidden="true" className="size-3.5 text-success" />
            : isUnverified ? <XCircle aria-hidden="true" className="size-3.5" /> : null}
          {isVerified ? t("settings.security.devices.verified", { defaultValue: "Verified" })
            : isUnverified ? t("settings.security.devices.unverified", { defaultValue: "Unverified" })
            : t("settings.security.devices.unknown", { defaultValue: "Verification unavailable" })}
        </p>
        <p className="truncate text-xs text-muted-foreground">
          {device.display_name && device.device_id}
          {device.last_seen_ts && (
            <>
              {" "}
              {t("settings.security.devices.lastSeen", {
                defaultValue: "· Last seen {{date}}",
                date: formatTimestamp(device.last_seen_ts),
              })}
            </>
          )}
          {device.last_seen_ip && <> · {device.last_seen_ip}</>}
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {isUnverified && !device.is_current && (
          <Button variant="outline" size="sm" disabled={disabled} onClick={onVerify}
            aria-label={t("settings.security.devices.verifyNamed", { defaultValue: "Verify {{device}}", device: name })}>
            {t("settings.security.devices.verifyDevice", { defaultValue: "Verify device" })}
          </Button>
        )}
        {!device.is_current && (
          <SimpleTooltip content={signOutLabel}>
            <Button
              variant="destructive-ghost"
              size="icon"
              onClick={onDelete}
              disabled={disabled}
              aria-label={signOutLabel}
            >
              <LogOut className="h-4 w-4" />
            </Button>
          </SimpleTooltip>
        )}
      </div>
    </div>
  );
}

function getDeviceIcon(displayName: string | null): typeof Monitor {
  if (!displayName) return Monitor;
  const lower = displayName.toLowerCase();
  if (["ios", "android", "mobile", "phone"].some((keyword) => lower.includes(keyword))) {
    return Smartphone;
  }
  if (["web", "browser"].some((keyword) => lower.includes(keyword))) return Globe;
  return Monitor;
}

function formatTimestamp(ms: number): string {
  const date = new Date(ms);
  return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}
