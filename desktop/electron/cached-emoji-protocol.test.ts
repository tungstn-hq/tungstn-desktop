import { describe, expect, it, vi } from "vitest";
import { MediaPlaybackProtocolService } from "./media-playback-protocol";
import { APP_ORIGIN } from "./security";

const { register } = vi.hoisted(() => ({ register: vi.fn() }));
vi.mock("electron", () => ({ protocol: { handle: register } }));

describe("verified cached emoji playback", () => {
  it("reads a scoped copy through the sidecar and preserves the original media path", async () => {
    const data = Buffer.from("GIF89aemoji").toString("base64");
    const invoke = vi.fn().mockResolvedValue({ data, mimeType: "image/gif" });
    new MediaPlaybackProtocolService({ sidecarInvoke: invoke }).registerPlaybackProtocol();
    const handler = register.mock.lastCall?.[1];
    const request = { clientId: "a", roomId: "!room:test", sha256: "base64:" + "A".repeat(43) + "=" };
    const url = "tungstn-media-playback://emoji/?" + new URLSearchParams(request);
    const trustedHeaders = { "Sec-Fetch-Site": "cross-site", Origin: APP_ORIGIN };
    const result: Response = await handler(new Request(url, { headers: trustedHeaders }));
    expect(invoke).toHaveBeenCalledWith("read_cached_emoji", request);
    expect(result.headers.get("Content-Type")).toBe("image/gif");
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    expect(await result.text()).toBe("GIF89aemoji");
    invoke.mockResolvedValueOnce(null);
    expect((await handler(new Request(url, { headers: trustedHeaders }))).status).toBe(404);
    await handler(new Request("tungstn-media-playback://media?clientId=a&source=mxc://test/image", { headers: trustedHeaders }));
    expect(invoke).toHaveBeenLastCalledWith("fetch_media", { clientId: "a", url: "mxc://test/image" });
  });
});
