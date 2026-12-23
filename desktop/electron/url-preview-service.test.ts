import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { processRemoteImage } from "./remote-image-process";
import {
  URL_PREVIEW_BUSY_ERROR_MESSAGE,
  UrlPreviewService,
  canonicalizeOEmbedTargetUrl,
  type UrlPreviewRecord,
} from "./url-preview-service";

async function makePngDataUrl(width: number, height: number): Promise<string> {
  const bytes = await sharp({
    create: { width, height, channels: 4, background: { r: 20, g: 120, b: 220, alpha: 1 } },
  }).png().toBuffer();
  return `data:image/png;base64,${bytes.toString("base64")}`;
}

async function makeAnimatedGifDataUrl(): Promise<string> {
  const frameA = await sharp({
    create: { width: 32, height: 32, channels: 4, background: "#ff0000" },
  }).png().toBuffer();
  const frameB = await sharp({
    create: { width: 32, height: 32, channels: 4, background: "#0000ff" },
  }).png().toBuffer();
  const gif = await sharp([frameA, frameB], { join: { animated: true } })
    .gif({ delay: [100, 100], loop: 0 })
    .toBuffer();
  return `data:image/gif;base64,${gif.toString("base64")}`;
}

function samplePreview(overrides: Partial<UrlPreviewRecord> = {}): UrlPreviewRecord {
  return {
    url: "https://www.youtube.com/watch?v=marQriyYulo",
    title: "Sample Video",
    description: null,
    image_url: null,
    site_name: "YouTube",
    author_name: "Author",
    embed_url: "https://www.youtube-nocookie.com/embed/marQriyYulo?autoplay=1&rel=0&modestbranding=1",
    ...overrides,
  };
}

describe("UrlPreviewService and url-preview-thumbnail utility processor", () => {
  it("transcodes valid thumbnails to bounded static WebP and flattens animated GIFs", async () => {
    const bigPng = await makePngDataUrl(1920, 1080);
    const animatedGif = await makeAnimatedGifDataUrl();

    const invokeSidecar = vi.fn()
      .mockResolvedValueOnce(samplePreview({ image_url: bigPng }))
      .mockResolvedValueOnce(samplePreview({
        url: "https://vimeo.com/76979871",
        site_name: "Vimeo",
        embed_url: "https://player.vimeo.com/video/76979871?autoplay=1&dnt=1",
        image_url: animatedGif,
      }));

    const service = new UrlPreviewService({
      invokeSidecar,
      transcodeThumbnail: async (bytes) => (await processRemoteImage({ kind: "url-preview-thumbnail" }, bytes)) as Buffer,
    });

    const yt = await service.fetch({ url: "https://youtu.be/marQriyYulo" });
    expect(yt?.image_url).toMatch(/^data:image\/webp;base64,/);
    const ytBuf = Buffer.from(yt!.image_url!.split(",")[1]!, "base64");
    const ytMeta = await sharp(ytBuf, { animated: true }).metadata();
    expect(ytMeta.format).toBe("webp");
    expect(ytMeta.width).toBe(960);
    expect(ytMeta.height).toBe(540);
    expect(ytMeta.pages ?? 1).toBe(1);

    const vimeo = await service.fetch({ url: "https://vimeo.com/76979871" });
    expect(vimeo?.image_url).toMatch(/^data:image\/webp;base64,/);
    const vimeoBuf = Buffer.from(vimeo!.image_url!.split(",")[1]!, "base64");
    const vimeoMeta = await sharp(vimeoBuf, { animated: true }).metadata();
    expect(vimeoMeta.format).toBe("webp");
    expect(vimeoMeta.pages ?? 1).toBe(1);
  });

  it("strips invalid embed_url and degrades corrupt/non-data/failed thumbnails to image_url: null", async () => {
    const transcodeThumbnail = vi.fn(async (bytes: Buffer) =>
      (await processRemoteImage({ kind: "url-preview-thumbnail" }, bytes)) as Buffer);

    const invokeSidecar = vi.fn()
      .mockResolvedValueOnce(samplePreview({
        embed_url: "https://evil.example/embed/123",
        image_url: "https://i.ytimg.com/vi/marQriyYulo/hqdefault.jpg",
      }))
      .mockResolvedValueOnce(samplePreview({
        embed_url: "https://player.vimeo.com/video/76979871?autoplay=1", // missing dnt=1
        image_url: `data:image/jpeg;base64,${Buffer.from("not-an-image").toString("base64")}`,
      }))
      .mockResolvedValueOnce(samplePreview({
        image_url: `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`,
      }));

    const service = new UrlPreviewService({ invokeSidecar, transcodeThumbnail });

    const r1 = await service.fetch({ url: "https://youtu.be/11111111111" });
    expect(r1?.embed_url).toBeNull();
    expect(r1?.image_url).toBeNull();

    const r2 = await service.fetch({ url: "https://vimeo.com/76979871" });
    expect(r2?.embed_url).toBeNull();
    expect(r2?.image_url).toBeNull();

    const r3 = await service.fetch({ url: "https://youtu.be/22222222222" });
    expect(r3?.image_url).toBeNull();
  });

  it("rejects invalid, unsupported, or oversized url arguments without calling sidecar", async () => {
    const invokeSidecar = vi.fn();
    const service = new UrlPreviewService({ invokeSidecar });

    for (const badArgs of [
      null,
      {},
      { url: "" },
      { url: 123 },
      { url: `https://youtu.be/${"a".repeat(2050)}` },
      { url: "https://example.org/not-supported" },
      { url: "https://soundcloud.com/discover/sets" },
      { url: "https://soundcloud.com/artist/track?secret_token=s-One&secret_token=s-Two" },
      { url: "https://soundcloud.com/artist/track/s-Path1?secret_token=s-Query2" },
    ]) {
      expect(await service.fetch(badArgs)).toBeNull();
    }
    expect(invokeSidecar).not.toHaveBeenCalled();
  });

  it("canonicalizes cache keys so query/fragment/host variants share cache and in-flight entries", async () => {
    const invokeSidecar = vi.fn(async (url: string) => samplePreview({ url }));
    const service = new UrlPreviewService({ invokeSidecar });

    // YouTube variants with cache-buster query/fragment collapse to the same canonical key.
    await service.fetch({ url: "https://youtu.be/marQriyYulo?si=tracker1&t=1m30s#frag1" });
    await service.fetch({ url: "https://www.youtube.com/watch?v=marQriyYulo&start=90&utm_source=x#frag2" });
    await service.fetch({ url: "https://m.youtube.com/shorts/marQriyYulo?t=90s&cb=999" });
    expect(invokeSidecar).toHaveBeenCalledTimes(1);
    expect(invokeSidecar).toHaveBeenLastCalledWith("https://www.youtube.com/watch?v=marQriyYulo&start=90");

    // Different start timestamps stay distinct.
    await service.fetch({ url: "https://youtu.be/marQriyYulo?t=120" });
    expect(invokeSidecar).toHaveBeenCalledTimes(2);

    // Vimeo path vs query hash case-insensitively share cache.
    await service.fetch({ url: "https://vimeo.com/76979871/AbCdEf?utm=1" });
    await service.fetch({ url: "https://player.vimeo.com/video/76979871?h=abcdef&cb=2" });
    expect(invokeSidecar).toHaveBeenCalledTimes(3);
    expect(invokeSidecar).toHaveBeenLastCalledWith("https://vimeo.com/76979871/abcdef");

    // Spotify /intl-xx/, SoundCloud matching path/query secret_token, public /sets/s-*, X, TikTok.
    expect(canonicalizeOEmbedTargetUrl("https://open.spotify.com/intl-de/track/4cOdK2wGLETKBW3PvgPWqT?si=1")).toBe(
      "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
    );
    expect(canonicalizeOEmbedTargetUrl("https://soundcloud.com/dj/sets/s-summer-mix?utm=1")).toBe(
      "https://soundcloud.com/dj/sets/s-summer-mix",
    );
    expect(canonicalizeOEmbedTargetUrl("https://soundcloud.com/dj/track/s-Tok1?secret_token=s-Tok1&utm=1")).toBe(
      "https://soundcloud.com/dj/track/s-Tok1",
    );
    expect(canonicalizeOEmbedTargetUrl("https://mobile.twitter.com/alice/status/123456?s=20")).toBe(
      "https://x.com/alice/status/123456",
    );
    expect(canonicalizeOEmbedTargetUrl("https://tiktok.com/@creator/video/7123456789012345678?foo=bar")).toBe(
      "https://www.tiktok.com/@creator/video/7123456789012345678",
    );
  });

  it("validates canonicalUrl and enforces defensive string-length bounds on sidecar results", async () => {
    const invokeSidecar = vi.fn()
      .mockResolvedValueOnce(samplePreview({ url: "http://www.youtube.com/watch?v=marQriyYulo" }))
      .mockResolvedValueOnce(samplePreview({ url: "https://user:pass@www.youtube.com/watch?v=marQriyYulo" }))
      .mockResolvedValueOnce(samplePreview({ url: "https://www.youtube.com:443/watch?v=marQriyYulo" }))
      .mockResolvedValueOnce(samplePreview({ url: "https://www.youtube.com./watch?v=marQriyYulo" }))
      .mockResolvedValueOnce(samplePreview({ url: "https://www.youtube.com/watch?v=marQriyYulo\n" }))
      .mockResolvedValueOnce(samplePreview({ url: "https://www.youtube.com/watch?v=marQriyYulo#frag" }))
      .mockResolvedValueOnce(samplePreview({ url: "https://1.1.1.1/watch?v=marQriyYulo" }))
      .mockResolvedValueOnce(samplePreview({ url: "https://evil.example/video/123" }))
      .mockResolvedValueOnce(samplePreview({
        title: "😀".repeat(600), // 2400 UTF-8 bytes
        description: "b".repeat(5000),
        author_name: "c".repeat(1000),
        site_name: "S".repeat(200),
      }));

    const service = new UrlPreviewService({ invokeSidecar });
    for (let i = 0; i < 8; i += 1) {
      expect(await service.fetch({ url: `https://youtu.be/bad_${String(i).padStart(7, "0")}` })).toBeNull();
    }

    const bounded = await service.fetch({ url: "https://youtu.be/bounded1234" });
    expect(bounded).not.toBeNull();
    expect(Buffer.byteLength(bounded!.title!, "utf8")).toBeLessThanOrEqual(1200);
    expect(bounded!.title!.length).toBeLessThanOrEqual(1200);
    // Never splits a UTF-16 surrogate pair.
    expect(bounded!.title!).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    expect(bounded!.description!.length).toBeLessThanOrEqual(2400);
    expect(bounded!.author_name!.length).toBeLessThanOrEqual(600);
    expect(bounded!.site_name!.length).toBeLessThanOrEqual(64);
  });

  it("deduplicates in-flight fetches, caches 10m positive / 30s negative, never caches rejections, and clears on logout", async () => {
    let clock = 1_000_000;
    let resolveInFlight!: (value: UrlPreviewRecord | null) => void;
    const invokeSidecar = vi.fn()
      .mockImplementationOnce(() => new Promise<UrlPreviewRecord | null>((r) => { resolveInFlight = r; }))
      .mockResolvedValueOnce(null)
      .mockRejectedValueOnce(new Error("transient sidecar failure"))
      .mockResolvedValueOnce(samplePreview({ title: "Recovered" }))
      .mockResolvedValueOnce(samplePreview({ title: "After Clear" }));

    const service = new UrlPreviewService({ invokeSidecar, now: () => clock });

    // In-flight deduplication
    const p1 = service.fetch({ url: "https://youtu.be/marQriyYulo" });
    const p2 = service.fetch({ url: "https://youtu.be/marQriyYulo" });
    resolveInFlight(samplePreview());
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1?.title).toBe("Sample Video");
    expect(r2).toEqual(r1);
    expect(invokeSidecar).toHaveBeenCalledTimes(1);

    // Positive TTL (10m)
    clock += 9 * 60 * 1000;
    expect((await service.fetch({ url: "https://youtu.be/marQriyYulo" }))?.title).toBe("Sample Video");
    expect(invokeSidecar).toHaveBeenCalledTimes(1);

    // Negative TTL (30s)
    expect(await service.fetch({ url: "https://vimeo.com/111" })).toBeNull();
    expect(invokeSidecar).toHaveBeenCalledTimes(2);
    clock += 20_000;
    expect(await service.fetch({ url: "https://vimeo.com/111" })).toBeNull();
    expect(invokeSidecar).toHaveBeenCalledTimes(2);

    // Rejections are NEVER cached
    await expect(service.fetch({ url: "https://vimeo.com/222" })).rejects.toThrow("transient sidecar failure");
    expect((await service.fetch({ url: "https://vimeo.com/222" }))?.title).toBe("Recovered");
    expect(invokeSidecar).toHaveBeenCalledTimes(4);

    // clear() invalidates cache immediately
    service.clear();
    expect((await service.fetch({ url: "https://youtu.be/marQriyYulo" }))?.title).toBe("After Clear");
    expect(invokeSidecar).toHaveBeenCalledTimes(5);
  });

  it("drops stale in-flight results when clear() runs mid-flight", async () => {
    let resolveSlow!: (value: UrlPreviewRecord | null) => void;
    const invokeSidecar = vi.fn()
      .mockImplementationOnce(() => new Promise<UrlPreviewRecord | null>((r) => { resolveSlow = r; }))
      .mockResolvedValueOnce(samplePreview({ title: "Fresh Account" }));

    const service = new UrlPreviewService({ invokeSidecar });
    const pending = service.fetch({ url: "https://youtu.be/marQriyYulo" });
    service.clear();
    resolveSlow(samplePreview({ title: "Old Account Secret" }));

    expect(await pending).toBeNull();
    expect((await service.fetch({ url: "https://youtu.be/marQriyYulo" }))?.title).toBe("Fresh Account");
    expect(invokeSidecar).toHaveBeenCalledTimes(2);
  });

  it("enforces max 4 active + 16 queued concurrency cap and rejects excess with busy error without negative caching", async () => {
    const resolvers: Array<() => void> = [];
    const invokeSidecar = vi.fn((url: string) => new Promise<UrlPreviewRecord>((resolve) => {
      resolvers.push(() => resolve(samplePreview({ url })));
    }));
    const service = new UrlPreviewService({ invokeSidecar });

    const requests: Array<Promise<UrlPreviewRecord | null>> = [];
    // 4 active + 16 queued = 20 admitted
    for (let i = 0; i < 20; i += 1) {
      requests.push(service.fetch({ url: `https://youtu.be/id_${String(i).padStart(8, "0")}` }));
    }
    expect(invokeSidecar).toHaveBeenCalledTimes(4);

    // Unsupported URLs do not fail busy and do not consume queue slots.
    expect(await service.fetch({ url: "https://example.org/unsupported" })).toBeNull();

    // 21st unique supported URL rejects with static busy error instead of returning cacheable null.
    await expect(service.fetch({ url: "https://youtu.be/overflow123" })).rejects.toThrow(
      URL_PREVIEW_BUSY_ERROR_MESSAGE,
    );

    // Drain all 20 admitted tasks
    while (resolvers.length > 0) {
      resolvers.shift()!();
      await Promise.resolve();
      await Promise.resolve();
    }
    const results = await Promise.all(requests);
    expect(results.every((item) => item !== null)).toBe(true);
    expect(invokeSidecar).toHaveBeenCalledTimes(20);

    // Overflowed URL was NOT negatively cached and succeeds once queue capacity frees up.
    const retryPromise = service.fetch({ url: "https://youtu.be/overflow123" });
    expect(invokeSidecar).toHaveBeenCalledTimes(21);
    resolvers.shift()!();
    expect((await retryPromise)?.url).toBe("https://www.youtube.com/watch?v=overflow123");
  });

  it("enforces 64-entry LRU cache bound", async () => {
    const invokeSidecar = vi.fn(async (url: string) => samplePreview({ url }));
    const service = new UrlPreviewService({ invokeSidecar });

    for (let i = 0; i < 65; i += 1) {
      await service.fetch({ url: `https://youtu.be/vid_${String(i).padStart(7, "0")}` });
    }
    expect(invokeSidecar).toHaveBeenCalledTimes(65);

    // Entry 0 was evicted by entry 64 -> triggers a fresh fetch
    await service.fetch({ url: "https://youtu.be/vid_0000000" });
    expect(invokeSidecar).toHaveBeenCalledTimes(66);
  });

  it("enforces 8 MiB byte-cap LRU eviction below the 64-entry limit", async () => {
    // Each valid WebP thumbnail payload is ~180 KiB binary (~240 KiB base64 -> ~480 KiB UTF-16 estimate),
    // so 20 entries exceed the 8 MiB cache byte limit well before 64 entries.
    const webpHeader = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00,
      0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
    ]);
    const bigWebp = Buffer.concat([webpHeader, Buffer.alloc(180 * 1024, 0x41)]);
    const inputPng = await makePngDataUrl(16, 16);

    const invokeSidecar = vi.fn(async (url: string) => samplePreview({ url, image_url: inputPng }));
    const service = new UrlPreviewService({
      invokeSidecar,
      transcodeThumbnail: async () => bigWebp,
    });

    for (let i = 0; i < 20; i += 1) {
      const result = await service.fetch({ url: `https://youtu.be/big_${String(i).padStart(7, "0")}` });
      expect(result?.image_url).toMatch(/^data:image\/webp;base64,/);
    }
    expect(invokeSidecar).toHaveBeenCalledTimes(20);

    // Recent entry 19 is still cached.
    await service.fetch({ url: "https://youtu.be/big_0000019" });
    expect(invokeSidecar).toHaveBeenCalledTimes(20);

    // Oldest entry 0 was evicted by byte-cap despite only 20 entries (< 64).
    await service.fetch({ url: "https://youtu.be/big_0000000" });
    expect(invokeSidecar).toHaveBeenCalledTimes(21);
  });

  it("retries url-preview-thumbnail encoding at quality 60 when quality 82 exceeds 192 KiB", async () => {
    // Deterministic high-entropy pseudo-random 960x540 RGB image so quality 82 exceeds 192 KiB
    // while quality 60 compresses below 192 KiB.
    const width = 960;
    const height = 540;
    const raw = Buffer.alloc(width * height * 3);
    let state = 0x1234_5678;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        // 3x3 block noise produces ~220-260 KiB at q=82 and compresses under 192 KiB at q=60.
        if (x % 3 === 0 && y % 3 === 0) {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        }
        const offset = (y * width + x) * 3;
        raw[offset] = (state >>> 24) & 0xff;
        raw[offset + 1] = (state >>> 16) & 0xff;
        raw[offset + 2] = (state >>> 8) & 0xff;
      }
    }
    const noisyJpeg = await sharp(raw, { raw: { width, height, channels: 3 } })
      .jpeg({ quality: 88 })
      .toBuffer();

    const q82Size = (await sharp(noisyJpeg).webp({ quality: 82 }).toBuffer()).length;
    expect(q82Size).toBeGreaterThan(192 * 1024);

    const output = (await processRemoteImage({ kind: "url-preview-thumbnail" }, noisyJpeg)) as Buffer;
    expect(output.length).toBeLessThanOrEqual(192 * 1024);
    const meta = await sharp(output).metadata();
    expect(meta.format).toBe("webp");
    expect(meta.width).toBe(960);
    expect(meta.height).toBe(540);
  });
});
