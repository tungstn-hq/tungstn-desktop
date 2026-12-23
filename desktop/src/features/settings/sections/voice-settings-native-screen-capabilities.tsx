import { TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import type {
  VoipScreenCaptureSourceKind,
  VoipScreenShareCapabilities,
  VoipVideoCodec,
} from "@/core/types";

import type { NativeScreenShareCapabilityState } from "./voice-settings-model";

interface NativeScreenShareCapabilitiesProps {
  state: NativeScreenShareCapabilityState;
}

function formatBackend(backend: VoipScreenShareCapabilities["backend"]): string {
  switch (backend) {
    case "linux_portal_pipe_wire": return "Linux portal + PipeWire";
    case "mac_screen_capture_kit": return "ScreenCaptureKit";
    case "windows_graphics_capture": return "Windows Graphics Capture";
    case "unsupported": return "Unsupported";
  }
}

function formatCodec(codec: VoipVideoCodec): string {
  switch (codec) {
    case "h264": return "H.264";
    case "h265": return "H.265 / HEVC";
    case "vp8": return "VP8";
    case "vp9": return "VP9";
    case "av1": return "AV1";
  }
}

function formatCodecs(codecs: VoipVideoCodec[]): string {
  return codecs.length > 0 ? codecs.map(formatCodec).join(", ") : "None";
}

function formatSource(source: VoipScreenCaptureSourceKind): string {
  switch (source) {
    case "monitor": return "Monitor";
    case "window": return "Window";
  }
}

function formatSources(sources: VoipScreenCaptureSourceKind[]): string {
  if (sources.length === 0) return "None";
  return sources.map(formatSource).join(", ");
}

export function NativeScreenShareCapabilities({ state }: NativeScreenShareCapabilitiesProps) {
  if (state.status === "loading") {
    return (
      <CapabilityShell title="Native screen-share capability">
        <p className="text-xs text-muted-foreground">Inspecting the native capture and encoder path…</p>
      </CapabilityShell>
    );
  }
  if (state.status === "error") {
    return (
      <CapabilityShell title="Native screen-share capability">
        <p className="text-xs text-destructive">{state.message}</p>
      </CapabilityShell>
    );
  }

  const { capabilities } = state;
  const ready = capabilities.capture_available
    && (capabilities.publishable_hardware_codecs.length > 0
      || capabilities.publishable_software_codecs.length > 0);
  const sources = formatSources(capabilities.source_types);

  return (
    <CapabilityShell
      title="Native screen-share capability"
      badge={ready ? "Ready" : "Unavailable"}
      badgeReady={ready}
    >
      {!ready && (
        <div className="flex gap-2 rounded-md border border-destructive/60 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{capabilities.unavailable_reason ?? "No native publication path is available."}</span>
        </div>
      )}
      <dl className="grid gap-x-4 gap-y-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
        <CapabilityValue label="Capture backend" value={formatBackend(capabilities.backend)} />
        <CapabilityValue label="Picker sources" value={sources} />
        <CapabilityValue
          label="Portal interface"
          value={capabilities.portal_interface_version === null
            ? "Unavailable"
            : `Version ${capabilities.portal_interface_version}`}
        />
        <CapabilityValue
          label="Zero-copy preflight"
          value={capabilities.hardware_zero_copy_eligible ? "Eligible" : "Unavailable"}
        />
        <CapabilityValue
          label="Hardware detected"
          value={formatCodecs(capabilities.detected_hardware_codecs)}
        />
        <CapabilityValue
          label="Hardware publishable"
          value={formatCodecs(capabilities.publishable_hardware_codecs)}
        />
        <CapabilityValue
          label="Software publishable"
          value={formatCodecs(capabilities.publishable_software_codecs)}
        />
        <CapabilityValue label="E2EE publication" value={capabilities.e2ee_supported ? "Yes" : "No"} />
      </dl>
      <p className="text-xs text-muted-foreground">
        Preflight shows what native APIs and encoders are available. The active path below confirms
        whether the selected source actually negotiated DMA-BUF zero-copy.
      </p>
    </CapabilityShell>
  );
}

interface CapabilityShellProps {
  title: string;
  badge?: string;
  badgeReady?: boolean;
  children: ReactNode;
}

function CapabilityShell({ title, badge, badgeReady = false, children }: CapabilityShellProps) {
  return (
    <div className="space-y-3 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 font-medium text-foreground">
          {title}
        </div>
        {badge && (
          <span className={badgeReady
            ? "rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-500"
            : "rounded-md border border-destructive/70 bg-destructive/10 px-2.5 py-1 text-xs font-medium text-destructive"}
          >
            {badge}
          </span>
        )}
      </div>
      {children}
    </div>
  );
}

function CapabilityValue({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="font-medium text-foreground">{value}</dd>
    </div>
  );
}
