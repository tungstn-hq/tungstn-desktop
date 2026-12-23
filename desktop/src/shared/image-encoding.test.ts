import { describe, expect, it } from "vitest";
import { resolveImageCropRect } from "./image-encoding";

describe("image encoding crop math", () => {
  it("matches object-cover object-top for wide images", () => {
    expect(resolveImageCropRect(4000, 1000, { aspectRatio: 5 / 2 })).toEqual({
      x: 750,
      y: 0,
      width: 2500,
      height: 1000,
    });
  });

  it("matches object-cover object-top for tall images", () => {
    expect(resolveImageCropRect(1000, 1000, { aspectRatio: 5 / 2 })).toEqual({
      x: 0,
      y: 0,
      width: 1000,
      height: 400,
    });
  });

  it("applies zoom and normalized pan inside the source image", () => {
    expect(resolveImageCropRect(4000, 1000, {
      aspectRatio: 5 / 2,
      crop: {
        positionX: 1,
        positionY: 0.5,
        zoom: 2,
      },
    })).toEqual({
      x: 2750,
      y: 250,
      width: 1250,
      height: 500,
    });
  });
});
