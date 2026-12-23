// @vitest-environment happy-dom
import { createElement } from "react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupMediaRendererTestRoot,
  createMediaRendererTestRoot,
  type MediaRendererTestRoot,
} from "./media-message-test-harness";
import { LocationMessage } from "./media/location-message";

const { openExternalUrl } = vi.hoisted(() => ({ openExternalUrl: vi.fn() }));
vi.mock("@/core/platform/external", () => ({ openExternalUrl }));

describe("LocationMessage", () => {
  let testRoot: MediaRendererTestRoot;

  beforeEach(() => {
    openExternalUrl.mockClear();
    testRoot = createMediaRendererTestRoot();
  });

  afterEach(async () => {
    await cleanupMediaRendererTestRoot(testRoot);
  });

  async function renderLocation(geoUri: string, body = "Somewhere") {
    await act(async () => {
      testRoot.root.render(createElement(LocationMessage, { body, geoUri }));
    });
  }

  it.each([
    ["geo:52.1,4.3", "52.1", "4.3"],
    ["geo:90,180", "90", "180"],
    ["geo:-90.0,-180.00", "-90.0", "-180.00"],
    [" GEO:+12,-3.4,-5;CRS=WGS84;U=1.5;floor=B%202;indoor ", "%2B12", "-3.4"],
  ])("renders %s as a map link with only its latitude and longitude", async (geoUri, latitude, longitude) => {
    await renderLocation(geoUri);
    const link = testRoot.container.querySelector<HTMLAnchorElement>("a");
    expect(link?.textContent).toBe("Somewhere");
    expect(link?.getAttribute("href")).toBe(
      `https://www.openstreetmap.org/?mlat=${latitude}&mlon=${longitude}#map=16/${latitude}/${longitude}`,
    );
  });

  it("opens a map only when the received location link is activated", async () => {
    await renderLocation("geo:0,0");
    const link = testRoot.container.querySelector<HTMLAnchorElement>("a");
    expect(link).not.toBeNull();
    expect(testRoot.container.querySelector("img, iframe")).toBeNull();
    expect(openExternalUrl).not.toHaveBeenCalled();
    link?.click();
    expect(openExternalUrl).toHaveBeenCalledExactlyOnceWith(link?.href);
  });

  it.each([
    "geo:invalid",
    "https://example.org/location",
    "geo:91,0",
    "geo:-90.00000000000000001,0",
    "geo:0,180.001",
    "geo:0,-181",
    "geo:1,2junk",
    "geo:1,2,",
    "geo:1,2;crs=unknown",
    "geo:1,2;u=-1",
    "geo:1,2;u=1;crs=wgs84",
    "geo:1,2;u=1;u=2",
    "geo:1,2;name=%ZZ",
  ])("keeps the label and %s readable without a map action", async (geoUri) => {
    await renderLocation(geoUri);
    expect(testRoot.container.textContent).toContain("Somewhere");
    expect(testRoot.container.textContent).toContain(geoUri);
    expect(testRoot.container.querySelector("a, button, [role=link], img, iframe")).toBeNull();
    expect(openExternalUrl).not.toHaveBeenCalled();
  });

  it("shows the fallback label for an empty location", async () => {
    await renderLocation("", " ");
    expect(testRoot.container.textContent).toBe("Location");
    expect(testRoot.container.querySelector("a")).toBeNull();
  });
});
