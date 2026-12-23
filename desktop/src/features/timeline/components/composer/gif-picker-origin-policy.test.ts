// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearRemoteAnimatedImageCache,
  isRemoteAnimatedImageSessionApproved,
  loadRemoteAnimatedImageForClient,
  retainCachedRemoteAnimatedImage,
} from "../../model/remote-animated-image-cache";
import { useTrustedRemoteGifOriginsStore } from "../../state/trusted-remote-gif-origins-store";
import {
  classifyPickerPreview,
  extractHttpsSearchEndpointOrigin,
  extractRemoteHostname,
  prepareSentRemoteGifPreview,
  summarizeUntrustedPickerOrigins,
} from "./gif-picker-origin-policy";

describe("gif-picker-origin-policy", () => {
  afterEach(() => {
    clearRemoteAnimatedImageCache();
    useTrustedRemoteGifOriginsStore.setState({ originsByAccount: {} });
    vi.restoreAllMocks();
  });
  it("extracts only canonical public HTTPS search endpoint origins without ports", () => {
    expect(extractHttpsSearchEndpointOrigin("https://matrix.tungstn.io/gif-search/")).toBe(
      "https://matrix.tungstn.io",
    );
    expect(extractHttpsSearchEndpointOrigin("https://MATRIX.TUNGSTN.IO:443/gif-search/")).toBe(
      "https://matrix.tungstn.io",
    );
    expect(extractHttpsSearchEndpointOrigin("http://matrix.tungstn.io/gif-search")).toBeNull();
    expect(extractHttpsSearchEndpointOrigin("https://matrix.tungstn.io:8443/gif-search")).toBeNull();
    expect(extractHttpsSearchEndpointOrigin("https://127.0.0.1/gif-search")).toBeNull();
    expect(extractHttpsSearchEndpointOrigin("https://8.8.8.8/gif-search")).toBeNull();
    expect(extractHttpsSearchEndpointOrigin(null)).toBeNull();
  });

  it("classifies direct, same-origin, trusted, manually approved, untrusted, and invalid URLs", () => {
    const policy = {
      searchEndpointOrigin: "https://matrix.tungstn.io",
      trustedOrigins: ["https://media1.tenor.com"],
      manuallyApprovedUrls: {
        "https://gifdb.com/one.gif": true,
      },
    };

    expect(
      classifyPickerPreview("tungstn-media-playback://emoji?sha256=abc", policy),
    ).toEqual({ kind: "direct" });
    expect(
      classifyPickerPreview("https://matrix.tungstn.io/gif-search/media/1.sig/tok.gif", policy),
    ).toEqual({ kind: "allowed", origin: "https://matrix.tungstn.io" });
    expect(
      classifyPickerPreview("https://media1.tenor.com/m/abc/wave.gif", policy),
    ).toEqual({ kind: "allowed", origin: "https://media1.tenor.com" });
    expect(
      classifyPickerPreview("https://gifdb.com/one.gif#frag", policy),
    ).toEqual({ kind: "allowed", origin: "https://gifdb.com" });
    expect(
      classifyPickerPreview("https://gifdb.com/two.gif", policy),
    ).toEqual({ kind: "untrusted", origin: "https://gifdb.com", host: "gifdb.com" });
    expect(
      classifyPickerPreview("https://i.pinimg.com/originals/cat.gif", policy),
    ).toEqual({ kind: "untrusted", origin: "https://i.pinimg.com", host: "i.pinimg.com" });
    expect(classifyPickerPreview("http://insecure.example/cat.gif", policy)).toEqual({
      kind: "invalid",
    });
    expect(classifyPickerPreview("https://toString", policy)).toEqual({ kind: "invalid" });
  });

  it("summarizes untrusted origins sorted by descending count then host", () => {
    const policy = {
      searchEndpointOrigin: "https://matrix.tungstn.io",
      trustedOrigins: ["https://media1.tenor.com"],
      manuallyApprovedUrls: { "https://gifdb.com/approved.gif": true },
    };

    const summary = summarizeUntrustedPickerOrigins(
      [
        { previewUrl: "https://matrix.tungstn.io/gif-search/media/1.sig/a.gif" },
        { previewUrl: "https://media1.tenor.com/m/1/a.gif" },
        { previewUrl: "https://gifdb.com/approved.gif" },
        { previewUrl: "https://z.example/1.gif" },
        { previewUrl: "https://a.example/1.gif" },
        { previewUrl: "https://i.pinimg.com/1.gif" },
        { previewUrl: "https://i.pinimg.com/2.gif" },
        { previewUrl: "http://ignored.example/1.gif" },
        { previewUrl: "tungstn-media-playback://local" },
      ],
      policy,
    );

    expect(summary).toEqual([
      { origin: "https://i.pinimg.com", host: "i.pinimg.com", count: 2 },
      { origin: "https://a.example", host: "a.example", count: 1 },
      { origin: "https://z.example", host: "z.example", count: 1 },
    ]);
  });

  it("extracts hostnames only for HTTP(S) URLs", () => {
    expect(extractRemoteHostname("https://i.pinimg.com/originals/a.gif")).toBe("i.pinimg.com");
    expect(extractRemoteHostname("mxc://example.org/sticker")).toBeNull();
    expect(extractRemoteHostname("not a url")).toBeNull();
  });

  it("skips aliasing for trusted/same-origin sends and aliases cached previews for untrusted sends without direct approval", async () => {
    let counter = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:http://localhost/mock-${++counter}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    const previewUrl = "https://matrix.tungstn.io/gif-search/media/1.sig/abc.gif";
    const untrustedFull = "https://i.pinimg.com/originals/a.gif";
    const trustedFull = "https://media1.tenor.com/m/abc/wave.gif";
    const sameOriginFull = "https://matrix.tungstn.io/static/wave.gif";

    // Uncached untrusted URL does not approve direct fetch.
    expect(prepareSentRemoteGifPreview({
      clientId: "alice",
      previewUrl,
      fullResUrl: untrustedFull,
      customSearchUrl: "https://matrix.tungstn.io/gif-search",
    })).toBe("none");
    expect(isRemoteAnimatedImageSessionApproved("alice", untrustedFull)).toBe(false);

    // Seed proxied preview in cache, then send untrusted URL -> aliases without approving direct fetch.
    const seeded = await loadRemoteAnimatedImageForClient("alice", previewUrl, {
      loader: async () => ({
        ok: true,
        bytes: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]),
        mimeType: "image/gif",
      }),
    });
    expect(seeded.ok).toBe(true);
    if (seeded.ok) seeded.handle.release();

    expect(prepareSentRemoteGifPreview({
      clientId: "alice",
      previewUrl,
      fullResUrl: untrustedFull,
      customSearchUrl: "https://matrix.tungstn.io/gif-search",
    })).toBe("aliased-preview");
    expect(isRemoteAnimatedImageSessionApproved("alice", untrustedFull)).toBe(false);
    const alias = retainCachedRemoteAnimatedImage("alice", untrustedFull);
    expect(alias?.isPreviewAlias).toBe(true);
    alias?.release();

    // Trusted origin skips aliasing and marks session-approved for direct full-res load.
    useTrustedRemoteGifOriginsStore.getState().trustOrigin("alice", "https://media1.tenor.com");
    expect(prepareSentRemoteGifPreview({
      clientId: "alice",
      previewUrl,
      fullResUrl: trustedFull,
      customSearchUrl: "https://matrix.tungstn.io/gif-search",
    })).toBe("approved-direct");
    expect(isRemoteAnimatedImageSessionApproved("alice", trustedFull)).toBe(true);
    expect(retainCachedRemoteAnimatedImage("alice", trustedFull)).toBeNull();

    // Same origin as custom search endpoint skips aliasing and approves direct load.
    expect(prepareSentRemoteGifPreview({
      clientId: "alice",
      previewUrl,
      fullResUrl: sameOriginFull,
      customSearchUrl: "https://matrix.tungstn.io/gif-search",
    })).toBe("approved-direct");
    expect(isRemoteAnimatedImageSessionApproved("alice", sameOriginFull)).toBe(true);

    // Wildcard trusted origin allows all matching subdomains in both picker policy and send preparation.
    expect(extractHttpsSearchEndpointOrigin("https://*.tenor.com/gif-search")).toBeNull();
    expect(
      classifyPickerPreview("https://media3.giphy.com/media/1/200w.gif", {
        searchEndpointOrigin: "https://matrix.tungstn.io",
        trustedOrigins: ["https://*.giphy.com"],
        manuallyApprovedUrls: {},
      }),
    ).toEqual({ kind: "allowed", origin: "https://media3.giphy.com" });
    expect(
      classifyPickerPreview("https://a.b.giphy.com/media/1/200w.gif", {
        searchEndpointOrigin: "https://matrix.tungstn.io",
        trustedOrigins: ["https://*.giphy.com"],
        manuallyApprovedUrls: {},
      }),
    ).toEqual({ kind: "untrusted", origin: "https://a.b.giphy.com", host: "a.b.giphy.com" });
    expect(
      classifyPickerPreview("https://evilgiphy.com/1.gif", {
        searchEndpointOrigin: "https://matrix.tungstn.io",
        trustedOrigins: ["https://*.giphy.com"],
        manuallyApprovedUrls: {},
      }),
    ).toEqual({ kind: "untrusted", origin: "https://evilgiphy.com", host: "evilgiphy.com" });

    useTrustedRemoteGifOriginsStore.getState().trustOrigin("alice", "https://*.klipy.com");
    expect(prepareSentRemoteGifPreview({
      clientId: "alice",
      previewUrl,
      fullResUrl: "https://static2.klipy.com/cat.gif",
      customSearchUrl: "https://matrix.tungstn.io/gif-search",
    })).toBe("approved-direct");
    expect(isRemoteAnimatedImageSessionApproved("alice", "https://static2.klipy.com/cat.gif")).toBe(true);
  });
});
