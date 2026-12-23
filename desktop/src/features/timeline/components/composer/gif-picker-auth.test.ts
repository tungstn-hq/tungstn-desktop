import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchAuthenticatedGifSearchJson,
  fetchPublicGifSearchJson,
  isSameEndpointTarget,
  parseHttpsGifSearchBaseUrl,
} from "./gif-picker-auth";

const fetchAuthenticatedGifSearchMock = vi.hoisted(() => vi.fn());
const fetchGifSearchMock = vi.hoisted(() => vi.fn());

vi.mock("@/core/bridge/media", () => ({
  fetchAuthenticatedGifSearch: fetchAuthenticatedGifSearchMock,
  fetchGifSearch: fetchGifSearchMock,
}));

describe("gif picker Matrix OpenID auth", () => {
  afterEach(() => {
    fetchAuthenticatedGifSearchMock.mockReset();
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

  it("refuses to call Rust IPC for missing accounts, http://, IP literals, or private hosts", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchAuthenticatedGifSearchJson(
        "http://matrix.tungstn.io/gif-search",
        { kind: "categories" },
        "alice",
      ),
    ).rejects.toThrow("public https://");
    await expect(
      fetchAuthenticatedGifSearchJson(
        "https://192.168.1.5/gif-search",
        { kind: "categories" },
        "alice",
      ),
    ).rejects.toThrow("public https://");
    await expect(
      fetchAuthenticatedGifSearchJson(
        "https://printer.local/gif-search",
        { kind: "categories" },
        "alice",
      ),
    ).rejects.toThrow("public https://");
    await expect(
      fetchAuthenticatedGifSearchJson(
        "https://matrix.tungstn.io/gif-search",
        { kind: "categories" },
        null,
      ),
    ).rejects.toThrow("Sign in");

    expect(fetchAuthenticatedGifSearchMock).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("delegates authenticated search/categories to Rust with canonicalized base URL and never calls window.fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    fetchAuthenticatedGifSearchMock.mockResolvedValueOnce({
      outcome: "response",
      status: 200,
      body: JSON.stringify({ results: [], next: "2" }),
    });

    const response = await fetchAuthenticatedGifSearchJson(
      "https://MATRIX.TUNGSTN.IO:443/gif-search///",
      { kind: "search", query: "wave", limit: 24, pos: "1" },
      " alice ",
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(fetchAuthenticatedGifSearchMock).toHaveBeenCalledWith(
      "alice",
      "https://matrix.tungstn.io/gif-search",
      { kind: "search", query: "wave", limit: 24, pos: "1" },
    );
    expect(response.ok).toBe(true);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: [], next: "2" });
  });

  it("maps OpenID exchange rejections cleanly including 401, 403, 404/405/501, and 429", async () => {
    fetchAuthenticatedGifSearchMock
      .mockResolvedValueOnce({ outcome: "auth_exchange_rejected", status: 403 })
      .mockResolvedValueOnce({ outcome: "auth_exchange_rejected", status: 401 })
      .mockResolvedValueOnce({ outcome: "auth_exchange_rejected", status: 404 })
      .mockResolvedValueOnce({ outcome: "auth_exchange_rejected", status: 405 })
      .mockResolvedValueOnce({ outcome: "auth_exchange_rejected", status: 501 })
      .mockResolvedValueOnce({ outcome: "auth_exchange_rejected", status: 429 })
      .mockResolvedValueOnce({ outcome: "auth_exchange_rejected", status: 502 });

    const call = () => fetchAuthenticatedGifSearchJson(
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

  it("routes unauthenticated GIF search through Rust IPC with canonicalized public https:// URL and never calls window.fetch", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchPublicGifSearchJson("http://localhost:8080/gif", { kind: "categories" }, "alice"),
    ).rejects.toThrow("public https://");
    expect(fetchGifSearchMock).not.toHaveBeenCalled();

    fetchGifSearchMock.mockResolvedValueOnce({
      outcome: "response",
      status: 200,
      body: JSON.stringify({ results: [], next: "3" }),
    });

    const response = await fetchPublicGifSearchJson(
      "https://TENOR.EXAMPLE:443/gif///",
      { kind: "search", query: "wave", limit: 24, pos: null },
      " alice ",
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fetchGifSearchMock).toHaveBeenCalledWith(
      "alice",
      "https://tenor.example/gif",
      { kind: "search", query: "wave", limit: 24, pos: null },
    );
    expect(response.ok).toBe(true);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: [], next: "3" });
  });
});
