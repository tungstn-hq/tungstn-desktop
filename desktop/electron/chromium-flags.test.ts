import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const commandLineState = vi.hoisted(() => {
  const switches = new Map<string, string>();
  const commandLine = {
    hasSwitch: vi.fn((name: string) => switches.has(name)),
    getSwitchValue: vi.fn((name: string) => switches.get(name) ?? ""),
    appendSwitch: vi.fn((name: string, value?: string) => {
      switches.set(name, value ?? "");
    }),
    removeSwitch: vi.fn((name: string) => {
      switches.delete(name);
    }),
  };
  return { switches, commandLine };
});

vi.mock("electron", () => ({
  app: {
    commandLine: commandLineState.commandLine,
  },
}));

import {
  BACKGROUND_NETWORKING_DISABLED_FEATURES,
  BACKGROUND_NETWORKING_SWITCHES,
  appendDisabledChromiumFeatures,
  configureChromiumFlags,
} from "./chromium-flags";

function featureList(switchName: "enable-features" | "disable-features"): string[] {
  return commandLineState.commandLine
    .getSwitchValue(switchName)
    .split(",")
    .filter(Boolean);
}

describe("configureChromiumFlags background-networking lockdown", () => {
  const originalPlatform = process.platform;

  beforeEach(() => {
    commandLineState.switches.clear();
    vi.clearAllMocks();
  });

  afterEach(() => {
    Object.defineProperty(process, "platform", {
      value: originalPlatform,
      configurable: true,
    });
  });

  it("applies all background-networking switches and disabled Chromium features", () => {
    configureChromiumFlags();

    for (const [name, expectedValue] of BACKGROUND_NETWORKING_SWITCHES) {
      expect(commandLineState.commandLine.hasSwitch(name), name).toBe(true);
      expect(commandLineState.commandLine.getSwitchValue(name), name).toBe(
        expectedValue ?? "",
      );
    }

    const disabled = featureList("disable-features");
    for (const feature of BACKGROUND_NETWORKING_DISABLED_FEATURES) {
      expect(disabled).toContain(feature);
    }
    expect(new Set(disabled).size).toBe(disabled.length);
  });

  it("merges pre-existing --disable-features and deduplicates entries", () => {
    commandLineState.switches.set(
      "disable-features",
      "ExistingCustomFeature,Reporting,SpeculativePreconnect",
    );

    configureChromiumFlags();

    const disabled = featureList("disable-features");
    expect(disabled).toContain("ExistingCustomFeature");
    for (const feature of BACKGROUND_NETWORKING_DISABLED_FEATURES) {
      expect(disabled.filter((entry) => entry === feature)).toHaveLength(1);
    }
  });

  it("removes and overrides pre-existing switches such as --media-router=1", () => {
    commandLineState.switches.set("media-router", "1");
    commandLineState.switches.set("disable-background-networking", "stale");

    configureChromiumFlags();

    expect(commandLineState.commandLine.removeSwitch).toHaveBeenCalledWith(
      "media-router",
    );
    expect(commandLineState.commandLine.getSwitchValue("media-router")).toBe(
      "0",
    );
    expect(
      commandLineState.commandLine.getSwitchValue(
        "disable-background-networking",
      ),
    ).toBe("");
  });

  it("keeps --enable-features and --disable-features disjoint and strips conflicting pre-existing enabled features", () => {
    commandLineState.switches.set(
      "enable-features",
      "CustomRetainedFeature,NetworkErrorLogging,Reporting:param/1,OptimizationHints<StudyName,SpeculativePreconnect<Trial:k/v",
    );

    configureChromiumFlags();

    const enabled = featureList("enable-features");
    const disabled = featureList("disable-features");
    const enabledNames = new Set(enabled.map((entry) => entry.split(/[:<]/)[0]));
    const disabledNames = new Set(disabled.map((entry) => entry.split(/[:<]/)[0]));

    expect(enabled).toContain("CustomRetainedFeature");
    expect(enabled).toContain("OverlayScrollbar");
    expect(enabled).toContain("WebRTCPipeWireCapturer");
    expect(enabledNames.has("NetworkErrorLogging")).toBe(false);
    expect(enabledNames.has("Reporting")).toBe(false);
    expect(enabledNames.has("OptimizationHints")).toBe(false);
    expect(enabledNames.has("SpeculativePreconnect")).toBe(false);

    for (const feature of disabledNames) {
      expect(enabledNames.has(feature), `overlap on ${feature}`).toBe(false);
    }
  });

  it("preserves WebRtcHideLocalIpsWithMdns and never weakens TLS or webSecurity flags", () => {
    for (const platform of ["linux", "win32", "darwin"] as const) {
      commandLineState.switches.clear();
      Object.defineProperty(process, "platform", {
        value: platform,
        configurable: true,
      });

      configureChromiumFlags();

      const disabled = featureList("disable-features");
      expect(disabled).not.toContain("WebRtcHideLocalIpsWithMdns");
      expect(
        commandLineState.commandLine.hasSwitch("ignore-certificate-errors"),
      ).toBe(false);
      expect(
        commandLineState.commandLine.hasSwitch("allow-insecure-localhost"),
      ).toBe(false);
      expect(
        commandLineState.commandLine.hasSwitch("disable-web-security"),
      ).toBe(false);
    }
  });

  it("removes --enable-features entirely if appendDisabledChromiumFeatures strips the only enabled feature", () => {
    commandLineState.switches.set("enable-features", "NetworkErrorLogging");

    appendDisabledChromiumFeatures(["NetworkErrorLogging"]);

    expect(commandLineState.commandLine.hasSwitch("enable-features")).toBe(
      false,
    );
    expect(featureList("disable-features")).toEqual(["NetworkErrorLogging"]);
  });
});
