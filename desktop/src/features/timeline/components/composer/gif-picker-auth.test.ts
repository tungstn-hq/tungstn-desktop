import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchGifSearchJson,
  isKlipyGifSearchBaseUrl,
  isSameEndpointTarget,
  parseHttpsGifSearchBaseUrl,
} from "./gif-picker-auth";

const fetchGifSearchMock = vi.hoisted(() => vi.fn());

vi.mock("@/core/bridge/media", () => ({
  fetchGifSearch: fetchGifSearchMock,
}));

describe("gif picker auth and endpoint helpers", () => {
  afterEach(() => {
    fetchGifSearchMock.mockReset();
    vi.unstubAllGlobals();
  });

  it("canonicalizes public https:// base URLs and rejects insecure, IP-literal, private, query, fragment, and control URLs", () => {
    expect(parseHttpsGifSearchBaseUrl("https://matrix.tungstn.io/gif-search///")).toEqual({
      baseUrl: "https://matrix.tungstn.io/gif-search",
      origin: "https://matrix.tungstn.io",
    });
    expect(
      parseHttpsGifSearchBaseUrl("  https://MATRIX.TUNGSTN.IO:443/a/b/../gif-search/  "),
    ).toEqual({
      baseUrl: "https://matrix.tungstn.io/a/gif-search",
      origin: "https://matrix.tungstn.io",
    });
    expect(parseHttpsGifSearchBaseUrl("https://MATRIX.TUNGSTN.IO:443/")).toEqual({
      baseUrl: "https://matrix.tungstn.io",
      origin: "https://matrix.tungstn.io",
    });
    expect(parseHttpsGifSearchBaseUrl("https://matrix.tungstn.io:8443/gif-search/")).toEqual({
      baseUrl: "https://matrix.tungstn.io:8443/gif-search",
      origin: "https://matrix.tungstn.io:8443",
    });

    for (const bad of [
      "",
      "   ",
      "not-a-url",
      "http://matrix.tungstn.io/gif-search",
      "ftp://matrix.tungstn.io/gif-search",
      "https://user:pass@matrix.tungstn.io/gif-search",
      "https://user@matrix.tungstn.io/gif-search",
      "https://matrix.tungstn.io/gif-search?foo=bar",
      "https://matrix.tungstn.io/gif-search?",
      "https://matrix.tungstn.io/gif-search#frag",
      "https://matrix.tungstn.io/gif-search#",
      "https://matrix.tungstn.io\\gif-search",
      "https://matrix.tungstn.io/gif-search\u0007",
      "https://matrix.tungstn.io/gif search",
      "https://8.8.8.8/gif-search",
      "https://127.0.0.1/gif-search",
      "https://10.0.0.1/gif-search",
      "https://172.16.0.1/gif-search",
      "https://192.168.1.10/gif-search",
      "https://169.254.169.254/gif-search",
      "https://100.64.0.1/gif-search",
      "https://2130706433/gif-search",
      "https://0x7f000001/gif-search",
      "https://[2606:4700:4700::1111]/gif-search",
      "https://[::1]/gif-search",
      "https://[::ffff:7f00:1]/gif-search",
      "https://localhost/gif-search",
      "https://sub.localhost/gif-search",
      "https://printer.local/gif-search",
      "https://metadata.internal/gif-search",
      "https://home.arpa/gif-search",
      "https://router.home.arpa/gif-search",
      "https://intranet/gif-search",
      "https://matrix.tungstn.io./gif-search",
      "https://.matrix.tungstn.io/gif-search",
      "https://a..matrix.tungstn.io/gif-search",
    ]) {
      expect(parseHttpsGifSearchBaseUrl(bad), bad).toBeNull();
    }
  });

  it("identifies KLIPY HTTPS endpoints case-insensitively and rejects lookalikes or invalid URLs", () => {
    for (const klipyUrl of [
      "https://api.klipy.com/v2",
      "https://API.KLIPY.COM:443/v2///",
      "https://klipy.com/v2",
      "https://cdn.klipy.com/v2",
      "  https://edge.api.Klipy.Com/v2  ",
    ]) {
      expect(isKlipyGifSearchBaseUrl(klipyUrl), klipyUrl).toBe(true);
    }

    for (const nonKlipy of [
      null,
      "",
      "http://api.klipy.com/v2",
      "https://evilklipy.com/v2",
      "https://klipy.com.evil.example/v2",
      "https://api.klipy.com/v2?key=secret",
      "https://api.klipy.com/v2#frag",
      "https://user@api.klipy.com/v2",
      "https://tenor.googleapis.com/v2",
      "https://matrix.tungstn.io/gif-search",
    ]) {
      expect(isKlipyGifSearchBaseUrl(nonKlipy), String(nonKlipy)).toBe(false);
    }
  });

  it("compares canonicalized endpoint URLs so mixed-case and :443 match while dot-segments and sibling prefixes fail", () => {
    const base = parseHttpsGifSearchBaseUrl("https://matrix.tungstn.io/gif-search")!;
    expect(
      isSameEndpointTarget("https://MATRIX.TUNGSTN.IO:443/gif-search/api/v2/search?q=cat", base),
    ).toBe(true);
    expect(
      isSameEndpointTarget("https://matrix.tungstn.io/gif-search/../other/api/v2/search", base),
    ).toBe(false);
    expect(
      isSameEndpointTarget("https://matrix.tungstn.io/gif-search-evil/api/v2/search", base),
    ).toBe(false);
    expect(
      isSameEndpointTarget("https://evil.example/gif-search/api/v2/search", base),
    ).toBe(false);
    expect(
      isSameEndpointTarget("https://user@matrix.tungstn.io/gif-search/api/v2/search", base),
    ).toBe(false);
  });

  it("refuses to call Rust IPC for http://, IP literals, or private hosts", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchGifSearchJson("http://matrix.tungstn.io/gif-search", { kind: "categories" }, "alice"),
    ).rejects.toThrow("public https://");
    await expect(
      fetchGifSearchJson("http://localhost:8080/gif", { kind: "categories" }, "alice"),
    ).rejects.toThrow("public https://");
    await expect(
      fetchGifSearchJson("https://192.168.1.5/gif-search", { kind: "categories" }, "alice"),
    ).rejects.toThrow("public https://");
    await expect(
      fetchGifSearchJson("https://printer.local/gif-search", { kind: "categories" }, "alice"),
    ).rejects.toThrow("public https://");

    expect(fetchGifSearchMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("delegates search/categories to unified Rust IPC with canonicalized base URL, propagates authMode, and never calls window.fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    fetchGifSearchMock.mockResolvedValueOnce({
      outcome: "response",
      status: 200,
      authMode: "api_key",
      body: JSON.stringify({ results: [], next: "2" }),
    });

    const response = await fetchGifSearchJson(
      "https://API.KLIPY.COM:443/v2///",
      { kind: "search", query: "wave", limit: 24, pos: "1" },
      " alice ",
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(fetchGifSearchMock).toHaveBeenCalledWith(
      "alice",
      "https://api.klipy.com/v2",
      { kind: "search", query: "wave", limit: 24, pos: "1" },
    );
    expect(response.ok).toBe(true);
    expect(response.status).toBe(200);
    expect(response.authMode).toBe("api_key");
    expect(await response.json()).toEqual({ results: [], next: "2" });

    fetchGifSearchMock.mockResolvedValueOnce({
      outcome: "response",
      status: 200,
      authMode: "none",
      body: JSON.stringify({ results: [], next: "3" }),
    });
    const anonResponse = await fetchGifSearchJson(
      "https://TENOR.EXAMPLE:443/gif///",
      { kind: "categories" },
      "   ",
    );
    expect(fetchGifSearchMock).toHaveBeenLastCalledWith(
      null,
      "https://tenor.example/gif",
      { kind: "categories" },
    );
    expect(anonResponse.authMode).toBe("none");
  });

  it("maps OpenID exchange rejections cleanly including 401, 403, 404/405/501, and 429", async () => {
    fetchGifSearchMock
      .mockResolvedValueOnce({ outcome: "auth_exchange_rejected", status: 403 })
      .mockResolvedValueOnce({ outcome: "auth_exchange_rejected", status: 401 })
      .mockResolvedValueOnce({ outcome: "auth_exchange_rejected", status: 404 })
      .mockResolvedValueOnce({ outcome: "auth_exchange_rejected", status: 405 })
      .mockResolvedValueOnce({ outcome: "auth_exchange_rejected", status: 501 })
      .mockResolvedValueOnce({ outcome: "auth_exchange_rejected", status: 429 })
      .mockResolvedValueOnce({ outcome: "auth_exchange_rejected", status: 502 });

    const call = () => fetchGifSearchJson(
      "https://matrix.tungstn.io/gif-search",
      { kind: "categories" },
      "alice",
    );

    await expect(call()).rejects.toThrow("homeserver is not authorized");
    await expect(call()).rejects.toThrow("rejected");
    await expect(call()).rejects.toThrow("does not support Matrix OpenID");
    await expect(call()).rejects.toThrow("does not support Matrix OpenID");
    await expect(call()).rejects.toThrow("does not support Matrix OpenID");
    await expect(call()).rejects.toThrow("rate-limited");
    await expect(call()).rejects.toThrow("status 502");
  });
});
