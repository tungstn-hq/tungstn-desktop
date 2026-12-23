// @vitest-environment happy-dom

import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { VoipScreenShareCapabilities } from "@/core/types";
import { NativeScreenShareCapabilities } from "./voice-settings-native-screen-capabilities";

describe("NativeScreenShareCapabilities", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("shows AV1 only when the native hardware publication probe passed", async () => {
    const capabilities: VoipScreenShareCapabilities = {
      backend: "linux_portal_pipe_wire",
      capture_available: true,
      source_types: ["monitor", "window"],
      portal_interface_version: 5,
      hardware_zero_copy_eligible: true,
      detected_hardware_codecs: ["h264", "av1"],
      publishable_hardware_codecs: ["h264", "av1"],
      publishable_software_codecs: [],
      e2ee_supported: true,
      unavailable_reason: null,
    };

    await act(async () => {
      root.render(createElement(NativeScreenShareCapabilities, {
        state: { status: "ready", capabilities },
      }));
    });

    expect(container.textContent).toContain("Hardware detectedH.264, AV1");
    expect(container.textContent).toContain("Hardware publishableH.264, AV1");
    expect(container.textContent).toContain("Zero-copy preflightEligible");
    expect(container.textContent).toContain("E2EE publicationYes");
  });

  it("shows the native failure reason instead of falling back to browser assumptions", async () => {
    const capabilities: VoipScreenShareCapabilities = {
      backend: "linux_portal_pipe_wire",
      capture_available: false,
      source_types: [],
      portal_interface_version: null,
      hardware_zero_copy_eligible: false,
      detected_hardware_codecs: [],
      publishable_hardware_codecs: [],
      publishable_software_codecs: [],
      e2ee_supported: false,
      unavailable_reason: "No compatible portal was found.",
    };

    await act(async () => {
      root.render(createElement(NativeScreenShareCapabilities, {
        state: { status: "ready", capabilities },
      }));
    });

    expect(container.textContent).toContain("Unavailable");
    expect(container.textContent).toContain("No compatible portal was found.");
  });
});
