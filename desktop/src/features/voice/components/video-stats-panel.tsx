import { memo } from "react";
import { useTranslation } from "react-i18next";
import type { VideoDebugStats } from "./video-stats-types";

interface VideoStatsForNerdsPanelProps {
  stats: VideoDebugStats;
}

export function VideoStatsForNerdsPanel({ stats }: VideoStatsForNerdsPanelProps) {
  const { t } = useTranslation();

  return (
    <div className="pointer-events-none absolute left-3 top-3 z-10 w-[min(25rem,calc(100%-1.5rem))] rounded-sm bg-black/78 px-2.5 py-2 font-mono text-xs leading-tight text-white shadow-lg backdrop-blur-sm [contain:layout_style]">
      <div className="mb-1 flex items-center justify-between gap-3 border-b border-white/20 pb-1 text-xs font-semibold">
        <span>{t("voice.video.stats.title", { defaultValue: "Stats for nerds" })}</span>
        <span className="text-white/55">
          {new Date(stats.timestamp).toLocaleTimeString()}
        </span>
      </div>
      <StatsForNerdsRow label="Codec" value={stats.codec} />
      <StatsForNerdsRow label="Impl" value={stats.implementation} />
      {stats.nativeReceive && <>
        <StatsForNerdsRow label="Native path" value={stats.nativeReceive.path} />
        <StatsForNerdsRow label="Devices" value={stats.nativeReceive.devices} wrap />
        <StatsForNerdsRow label="Failures" value={stats.nativeReceive.failures} />
        <StatsForNerdsRow label="Stages" value={stats.nativeReceive.stages} />
        <StatsForNerdsRow label="Resources" value={stats.nativeReceive.resources} />
      </>}
      <StatsForNerdsRow
        label={stats.transportDirection === "transmit" ? "Transmit" : "Receive"}
        value={stats.transportResolution}
      />
      <StatsForNerdsRow label="Capture" value={stats.captureResolution} />
      <StatsForNerdsRow label="Viewport" value={stats.viewportResolution} />
      <StatsForNerdsRow label="FPS" value={stats.fps} />
      <StatsForNerdsRow label="Bitrate" value={stats.bitrate} />
      <StatsForNerdsRow label="Keyframes" value={stats.keyframes} />
      <StatsForNerdsRow label="Frames" value={stats.frames} />
      <StatsForNerdsRow label="Pacing" value={stats.pacing} />
      <StatsForNerdsRow label="Buffer" value={stats.buffer} />
      <StatsForNerdsRow label="Packets" value={stats.packets} />
      <StatsForNerdsRow label="Network" value={stats.network} />
      <StatsForNerdsRow label="Quality" value={stats.quality} />
      <StatsForNerdsRow label="QP" value={stats.qp} />
      {stats.audioStreams.map((audio, index) => (
        <StatsForNerdsRow key={`${audio}-${index}`} label={`Audio ${index + 1}`} value={audio} />
      ))}
    </div>
  );
}

const StatsForNerdsRow = memo(function StatsForNerdsRow({
  label,
  value,
  wrap = false,
}: {
  label: string;
  value: string;
  wrap?: boolean;
}) {
  return (
    <div className="grid grid-cols-[4.75rem_minmax(0,1fr)] gap-2">
      <span className="text-white/55">{label}</span>
      <span
        className={wrap ? "break-words text-white/90" : "truncate text-white/90"}
        title={value}
      >
        {value}
      </span>
    </div>
  );
});
