import { TriangleAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { VoipScreenShareRuntime } from "@/core/types";

interface ScreenShareRuntimeStatusProps {
  runtime: VoipScreenShareRuntime | null;
}

function formatBackend(runtime: VoipScreenShareRuntime): string {
  switch (runtime.backend) {
    case "linux_portal_pipe_wire":
      return "XDG Desktop Portal + PipeWire";
    case "mac_screen_capture_kit":
      return "ScreenCaptureKit";
    case "windows_graphics_capture":
      return "Windows Graphics Capture";
    case "unsupported":
      return "Unsupported";
  }
}

function formatCodec(codec: VoipScreenShareRuntime["codec"]): string {
  switch (codec) {
    case "h264":
      return "H.264";
    case "h265":
      return "H.265";
    case "vp8":
      return "VP8";
    case "vp9":
      return "VP9";
    case "av1":
      return "AV1";
  }
}

function formatActualFps(actualFpsMillihertz: number): string {
  if (actualFpsMillihertz === 0) return "Measuring…";
  return `${(actualFpsMillihertz / 1_000).toFixed(1)} fps`;
}

function formatBitrate(bitrateBps: number): string {
  if (bitrateBps >= 1_000_000) return `${(bitrateBps / 1_000_000).toFixed(1)} Mbps`;
  return `${Math.round(bitrateBps / 1_000)} kbps`;
}

export function ScreenShareRuntimeStatus({ runtime }: ScreenShareRuntimeStatusProps) {
  const { t } = useTranslation();
  if (!runtime) {
    return (
      <div className="py-3 text-sm">
        <div className="flex items-center gap-2 font-medium text-foreground">
          {t("settings.voice.videoQuality.nativeRuntime.title", {
            defaultValue: "Native screen-share path",
          })}
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          {t("settings.voice.videoQuality.nativeRuntime.inactive", {
            defaultValue: "Start a screen share to see the negotiated capture and encoder path.",
          })}
        </p>
      </div>
    );
  }

  const cpuFallback =
    runtime.memory_path === "cpu_copy" || runtime.acceleration === "software";

  return (
    <div className="space-y-3 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 font-medium text-foreground">
          {t("settings.voice.videoQuality.nativeRuntime.active", {
            defaultValue: "Active native screen-share path",
          })}
        </div>
        <span
          className={
            cpuFallback
              ? "rounded-md border border-destructive/70 bg-destructive/10 px-2.5 py-1 text-xs font-medium text-destructive"
              : "rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-500"
          }
        >
          {cpuFallback ? "CPU copy / software" : "Hardware zero-copy"}
        </span>
      </div>

      {cpuFallback && (
        <div className="flex gap-2 rounded-md border border-destructive/60 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            Hardware-accelerated capture is unavailable. Screen sharing is using a CPU path and may
            affect game performance.
            {runtime.fallback_reason ? ` ${runtime.fallback_reason}` : ""}
          </span>
        </div>
      )}

      <dl className="grid gap-x-4 gap-y-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
        <RuntimeValue label="Capture" value={formatBackend(runtime)} />
        <RuntimeValue label="Encoder" value={`${runtime.encoder} · ${formatCodec(runtime.codec)}`} />
        <RuntimeValue label="Output" value={`${runtime.width}×${runtime.height}`} />
        <RuntimeValue
          label="Frame rate"
          value={`${formatActualFps(runtime.actual_fps_millihertz)} / ${(runtime.effective_fps_millihertz / 1_000).toFixed(1)} fps target`}
        />
        <RuntimeValue
          label="LiveKit rate signal"
          value={
            runtime.requested_bitrate_bps === null ||
            runtime.requested_fps_millihertz === null
              ? "Waiting…"
              : `${formatBitrate(runtime.requested_bitrate_bps)} target · ${(runtime.requested_fps_millihertz / 1_000).toFixed(1)} fps observed`
          }
        />
        <RuntimeValue
          label="Encoder target"
          value={`${formatBitrate(runtime.effective_bitrate_bps)} · ${(runtime.effective_fps_millihertz / 1_000).toFixed(1)} fps (${runtime.target_fps} cap)`}
        />
        <RuntimeValue label="Encoded frames" value={runtime.encoded_frames.toLocaleString()} />
        <RuntimeValue label="Delivery drops" value={runtime.dropped_frames.toLocaleString()} />
      </dl>
    </div>
  );
}

function RuntimeValue({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium text-foreground">{value}</dd>
    </div>
  );
}
