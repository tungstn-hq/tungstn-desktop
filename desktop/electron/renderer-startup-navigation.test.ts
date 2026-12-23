import { describe, expect, it } from "vitest";
import {
  shouldMonitorRendererStartup,
  startsRendererDocument,
} from "./renderer-startup-navigation";

describe("renderer startup navigation", () => {
  it("starts a new renderer lifecycle for top-level document navigation", () => {
    expect(
      startsRendererDocument({
        isMainFrame: true,
        isSameDocument: false,
      }),
    ).toBe(true);
  });

  it("keeps renderer readiness across hash and history navigation", () => {
    expect(
      startsRendererDocument({
        isMainFrame: true,
        isSameDocument: true,
      }),
    ).toBe(false);
  });

  it("ignores subframe navigation", () => {
    expect(
      startsRendererDocument({
        isMainFrame: false,
        isSameDocument: false,
      }),
    ).toBe(false);
  });

  it("monitors the initial development renderer startup", () => {
    expect(
      shouldMonitorRendererStartup(
        { isMainFrame: true, isSameDocument: false },
        true,
        false,
      ),
    ).toBe(true);
  });

  it("keeps a ready development renderer across HMR reloads", () => {
    expect(
      shouldMonitorRendererStartup(
        { isMainFrame: true, isSameDocument: false },
        true,
        true,
      ),
    ).toBe(false);
  });

  it("monitors production document reloads", () => {
    expect(
      shouldMonitorRendererStartup(
        { isMainFrame: true, isSameDocument: false },
        false,
        true,
      ),
    ).toBe(true);
  });
});
