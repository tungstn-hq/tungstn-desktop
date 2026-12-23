// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchMediaThumbnail } from "./media";

describe("media bridge", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(window, "electronAPI");
  });

  it("fetches thumbnails through the allowlisted core command boundary", async () => {
    const fetchThumbnail = vi.fn().mockResolvedValue({
      data: "dGh1bWI=",
      mimeType: "image/jpeg",
    });

    Object.defineProperty(window, "electronAPI", {
      configurable: true,
      value: {
        coreCommands: {
          fetch_media_thumbnail: fetchThumbnail,
        },
      },
    });

    await expect(fetchMediaThumbnail({
      animated: false,
      clientId: "client-1",
      height: 1200,
      method: "scale",
      url: "mxc://example.org/image",
      width: 1600,
    })).resolves.toEqual({
      data: "dGh1bWI=",
      mimeType: "image/jpeg",
    });

    expect(fetchThumbnail).toHaveBeenCalledWith({
      animated: false,
      clientId: "client-1",
      height: 1200,
      method: "scale",
      url: "mxc://example.org/image",
      width: 1600,
    });
  });
});
