import { app } from "electron";
import { resolveLinuxPasswordStorePolicy } from "./linux-password-store-policy";

function configureLinuxPasswordStore(): void {
  if (process.platform !== "linux") return;

  const hasRequestedStore = app.commandLine.hasSwitch("password-store");
  const policy = resolveLinuxPasswordStorePolicy({
    environment: {
      desktopSession: process.env.DESKTOP_SESSION,
      kdeFullSession: process.env.KDE_FULL_SESSION,
      kdeSessionVersion: process.env.KDE_SESSION_VERSION,
      xdgCurrentDesktop: process.env.XDG_CURRENT_DESKTOP,
      xdgSessionDesktop: process.env.XDG_SESSION_DESKTOP,
    },
    requestedStore: hasRequestedStore
      ? app.commandLine.getSwitchValue("password-store")
      : undefined,
  });

  if (policy.rejectedRequestedStore) {
    console.warn(
      "[secure-storage] Ignoring an insecure or unsupported password-store override",
    );
  }

  if (hasRequestedStore) {
    app.commandLine.removeSwitch("password-store");
  }
  if (policy.store) {
    app.commandLine.appendSwitch("password-store", policy.store);
  }
}

function appendChromiumFeatures(features: string[]): void {
  const enabledFeatures = new Set(
    app.commandLine
      .getSwitchValue("enable-features")
      .split(",")
      .filter(Boolean),
  );
  for (const feature of features) enabledFeatures.add(feature);
  app.commandLine.removeSwitch("enable-features");
  app.commandLine.appendSwitch(
    "enable-features",
    Array.from(enabledFeatures).join(","),
  );
}

function appendChromiumBlinkFeatures(features: string[]): void {
  const enabledFeatures = new Set(
    app.commandLine
      .getSwitchValue("enable-blink-features")
      .split(",")
      .filter(Boolean),
  );
  for (const feature of features) enabledFeatures.add(feature);
  app.commandLine.removeSwitch("enable-blink-features");
  app.commandLine.appendSwitch(
    "enable-blink-features",
    Array.from(enabledFeatures).join(","),
  );
}

function appendChromiumFieldTrials(fieldTrials: string[]): void {
  const trialOrder: string[] = [];
  const trialGroups = new Map<string, string>();
  const appendPairs = (value: string) => {
    const parts = value.split("/").filter(Boolean);
    for (let index = 0; index + 1 < parts.length; index += 2) {
      const trial = parts[index];
      const group = parts[index + 1];
      if (!trial || !group) continue;
      if (!trialGroups.has(trial)) trialOrder.push(trial);
      trialGroups.set(trial, group);
    }
  };
  appendPairs(app.commandLine.getSwitchValue("force-fieldtrials"));
  for (const fieldTrial of fieldTrials) appendPairs(fieldTrial);
  app.commandLine.removeSwitch("force-fieldtrials");
  app.commandLine.appendSwitch(
    "force-fieldtrials",
    trialOrder.map((trial) => `${trial}/${trialGroups.get(trial)}`).join("/") +
      "/",
  );
}

export function configureChromiumFlags(): void {
  configureLinuxPasswordStore();

  // Enable overlay scrollbars globally: hides GTK native scrollbar arrows on
  // Linux and gives a thin floating thumb on all platforms.
  appendChromiumFeatures([
    "OverlayScrollbar",
    "MediaCapabilitiesEncodingInfoWebRtc",
    "MediaCapabilitiesQueryGpuFactories",
    "WebRTCPipeWireCapturer",
    "MacLoopbackAudioForScreenShare",
    "MacSckSystemAudioLoopbackOverride",
    ...(process.platform === "win32" ? ["WebRtcAllowWgcUsingTexture"] : []),
    ...(process.platform === "darwin"
      ? ["ApplicationAudioCaptureMac", "MacCatapLoopbackAudioForScreenShare"]
      : []),
    ...(process.platform === "darwin"
      ? [
          "PlatformHEVCEncoderSupport",
          "WebRtcAllowH265Send",
          "WebRtcAllowH265Receive",
        ]
      : []),
    "AcceleratedVideoEncoder",
    "VaapiVideoEncoder",
  ]);
  if (process.platform === "darwin") {
    appendChromiumBlinkFeatures(["GetDisplayMediaWindowAudioCapture"]);
    app.commandLine.appendSwitch("enable-webrtc-hw-h264-encoding");
    appendChromiumFieldTrials(["WebRTC-Video-H26xPacketBuffer/Enabled"]);
  }
  // Honor requested capture rates instead of Chromium's 50%-of-one-core budget.
  app.commandLine.appendSwitch(
    "webrtc-max-cpu-consumption-percentage",
    "100",
  );
}
