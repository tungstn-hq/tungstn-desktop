// @vitest-environment happy-dom

import { describe, expect, it } from "vitest";
import type { StateStorage } from "zustand/middleware";
import {
  createTrustedRemoteGifOriginsStore,
  isTrustedRemoteGifOriginMatch,
  MAX_TRUSTED_ORIGINS_PER_ACCOUNT,
  normalizeExactTrustedRemoteGifOrigin,
  normalizeTrustedRemoteGifOrigin,
  parseTrustedRemoteGifOriginInput,
  TRUSTED_REMOTE_GIF_ORIGINS_STORAGE_KEY,
} from "./trusted-remote-gif-origins-store";

function memoryStorage(initial: Record<string, string> = {}): StateStorage {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (name) => data.get(name) ?? null,
    setItem: (name, value) => {
      data.set(name, value);
    },
    removeItem: (name) => {
      data.delete(name);
    },
  };
}

describe("trusted-remote-gif-origins-store", () => {
  it("accepts only canonical public HTTPS origins without ports, paths, query, hash, or credentials", () => {
    expect(normalizeTrustedRemoteGifOrigin("https://media1.tenor.com")).toBe(
      "https://media1.tenor.com",
    );
    expect(normalizeTrustedRemoteGifOrigin("  https://gifdb.com  ")).toBe(
      "https://gifdb.com",
    );

    for (const invalid of [
      "",
      "   ",
      "https://8.8.8.8",
      "https://[2606:4700:4700::1111]",
      "http://media1.tenor.com",
      "https://media1.tenor.com:8443",
      "https://media1.tenor.com:443",
      "https://media1.tenor.com/",
      "https://media1.tenor.com/path",
      "https://media1.tenor.com?foo=bar",
      "https://media1.tenor.com#frag",
      "https://user@media1.tenor.com",
      "https://user:pass@media1.tenor.com",
      "https://MEDIA1.TENOR.COM",
      "https://localhost",
      "https://sub.localhost",
      "https://printer.local",
      "https://metadata.internal",
      "https://home.arpa",
      "https://127.0.0.1",
      "https://192.168.1.10",
      "https://192.88.99.1",
      "https://198.51.100.1",
      "https://203.0.113.1",
      "https://[::1]",
      "https://[::ffff:7f00:1]",
      "https://[2001:db8::1]",
      "https://[2001:10::1]",
      "https://[3fff::1]",
      "https://.example.org",
      "https://example.org.",
      "https://a..example.org",
      "https://example.org\\bad",
      "https://example.org\u0007",
      "not-a-url",
      null,
      undefined,
      42,
    ]) {
      expect(normalizeTrustedRemoteGifOrigin(invalid)).toBeNull();
    }
  });

  it("defaults empty, scopes per account, deduplicates, revokes empty account keys, and clears account", () => {
    const storage = memoryStorage();
    const store = createTrustedRemoteGifOriginsStore(storage);
    expect(store.getState().originsByAccount).toEqual({});

    store.getState().trustOrigin("alice@example.org", "https://media1.tenor.com");
    store.getState().trustOrigin("alice@example.org", "https://media1.tenor.com");
    store.getState().trustOrigin("alice@example.org", "https://gifdb.com");
    store.getState().trustOrigin("alice@example.org", "http://insecure.example.org");
    store.getState().trustOrigin("bob@example.org", "https://i.pinimg.com");

    expect(store.getState().originsByAccount["alice@example.org"]).toEqual([
      "https://media1.tenor.com",
      "https://gifdb.com",
    ]);
    expect(store.getState().isOriginTrusted("alice@example.org", "https://media1.tenor.com")).toBe(true);
    expect(store.getState().isOriginTrusted("bob@example.org", "https://media1.tenor.com")).toBe(false);

    const rehydrated = createTrustedRemoteGifOriginsStore(storage);
    expect(rehydrated.getState().isOriginTrusted("alice@example.org", "https://gifdb.com")).toBe(true);
    expect(rehydrated.getState().isOriginTrusted("bob@example.org", "https://i.pinimg.com")).toBe(true);

    rehydrated.getState().revokeOrigin("alice@example.org", "https://media1.tenor.com");
    expect(rehydrated.getState().originsByAccount["alice@example.org"]).toEqual(["https://gifdb.com"]);

    rehydrated.getState().revokeOrigin("alice@example.org", "https://gifdb.com");
    expect("alice@example.org" in rehydrated.getState().originsByAccount).toBe(false);

    rehydrated.getState().clearOriginsForAccount("bob@example.org");
    expect(rehydrated.getState().originsByAccount).toEqual({});
  });

  it("caps trusted origins per account at 64 entries keeping the newest entries", () => {
    const store = createTrustedRemoteGifOriginsStore(memoryStorage());
    for (let index = 0; index < MAX_TRUSTED_ORIGINS_PER_ACCOUNT + 5; index += 1) {
      store.getState().trustOrigin("alice", `https://host-${index}.example.org`);
    }

    const stored = store.getState().originsByAccount.alice ?? [];
    expect(stored).toHaveLength(MAX_TRUSTED_ORIGINS_PER_ACCOUNT);
    expect(stored[0]).toBe("https://host-5.example.org");
    expect(stored[stored.length - 1]).toBe(`https://host-${MAX_TRUSTED_ORIGINS_PER_ACCOUNT + 4}.example.org`);
  });

  it("sanitizes corrupt or invalid persisted JSON safely", () => {
    const broken = createTrustedRemoteGifOriginsStore(
      memoryStorage({ [TRUSTED_REMOTE_GIF_ORIGINS_STORAGE_KEY]: "{not-valid-json" }),
    );
    expect(broken.getState().originsByAccount).toEqual({});

    const mixed = createTrustedRemoteGifOriginsStore(
      memoryStorage({
        [TRUSTED_REMOTE_GIF_ORIGINS_STORAGE_KEY]: JSON.stringify({
          version: 1,
          state: {
            originsByAccount: {
              "": ["https://ignored.example.org"],
              alice: [
                "https://valid.example.org",
                "https://valid.example.org",
                "http://insecure.example.org",
                "https://127.0.0.1",
                "https://port.example.org:8443",
                "https://path.example.org/x",
                123,
              ],
              emptyAccount: ["http://bad.example.org"],
              badType: "not-an-array",
            },
          },
        }),
      }),
    );
    expect(mixed.getState().originsByAccount).toEqual({
      alice: ["https://valid.example.org"],
    });
  });

  it("ignores prototype-polluting account keys and safely handles Object.prototype names", () => {
    const raw = "{\"version\":1,\"state\":{\"originsByAccount\":{\"__proto__\":[\"https://evil.example\"],\"constructor\":[\"https://evil.example\"],\"prototype\":[\"https://evil.example\"],\"alice\":[\"https://media1.tenor.com\"]}}}";
    const store = createTrustedRemoteGifOriginsStore(
      memoryStorage({ [TRUSTED_REMOTE_GIF_ORIGINS_STORAGE_KEY]: raw }),
    );
    const map = store.getState().originsByAccount;
    expect(Object.getPrototypeOf(map)).toBe(Object.prototype);
    expect(map).toEqual({ alice: ["https://media1.tenor.com"] });

    expect(store.getState().isOriginTrusted("toString", "https://media1.tenor.com")).toBe(false);
    expect(store.getState().isOriginTrusted("constructor", "https://media1.tenor.com")).toBe(false);
    expect(store.getState().isOriginTrusted("__proto__", "https://evil.example")).toBe(false);

    store.getState().trustOrigin("__proto__", "https://evil.example");
    store.getState().trustOrigin("constructor", "https://evil.example");
    store.getState().revokeOrigin("toString", "https://media1.tenor.com");
    store.getState().clearOriginsForAccount("toString");
    expect(store.getState().originsByAccount).toEqual({ alice: ["https://media1.tenor.com"] });
  });

  it("supports strict left-most HTTPS subdomain wildcards and rejects over-broad patterns", () => {
    expect(normalizeTrustedRemoteGifOrigin("https://*.tenor.com")).toBe("https://*.tenor.com");
    expect(normalizeTrustedRemoteGifOrigin("https://*.giphy.com")).toBe("https://*.giphy.com");
    expect(normalizeTrustedRemoteGifOrigin("https://*.klipy.com")).toBe("https://*.klipy.com");
    expect(normalizeTrustedRemoteGifOrigin("https://*.cdn.example.co.uk")).toBe("https://*.cdn.example.co.uk");
    expect(normalizeTrustedRemoteGifOrigin("https://*.myorg.eu.org")).toBe("https://*.myorg.eu.org");
    expect(normalizeExactTrustedRemoteGifOrigin("https://*.tenor.com")).toBeNull();
    // Exact origins on multi-tenant hosts remain allowed (only wildcards are blocked).
    expect(normalizeTrustedRemoteGifOrigin("https://alice.github.io")).toBe("https://alice.github.io");
    expect(normalizeTrustedRemoteGifOrigin("https://d12345.cloudfront.net")).toBe("https://d12345.cloudfront.net");

    for (const badWildcard of [
      "https://*",
      "https://*.",
      "https://*.com",
      "https://*.org",
      "https://*.co.uk",
      "https://*.com.au",
      "https://*.co.jp",
      "https://*.com.br",
      "https://*.eu.org",
      "https://*.uk.com",
      "https://*.us.com",
      "https://*.de.com",
      "https://*.github.io",
      "https://*.gitlab.io",
      "https://*.bitbucket.io",
      "https://*.githubusercontent.com",
      "https://*.cloudfront.net",
      "https://*.pages.dev",
      "https://*.web.app",
      "https://*.firebaseapp.com",
      "https://*.netlify.app",
      "https://*.vercel.app",
      "https://*.herokuapp.com",
      "https://*.amazonaws.com",
      "https://*.s3.amazonaws.com",
      "https://*.s3.us-east-1.amazonaws.com",
      "https://*.execute-api.us-east-1.amazonaws.com",
      "https://*.azurewebsites.net",
      "https://*.azureedge.net",
      "https://*.blob.core.windows.net",
      "https://*.account.blob.core.windows.net",
      "https://*.workers.dev",
      "https://*.r2.dev",
      "https://*.r2.cloudflarestorage.com",
      "https://*.acct.r2.cloudflarestorage.com",
      "https://*.fly.dev",
      "https://*.onrender.com",
      "https://*.appspot.com",
      "https://*.googleapis.com",
      "https://*.storage.googleapis.com",
      "https://*.firebasestorage.googleapis.com",
      "https://*.googleusercontent.com",
      "https://*.fastly.net",
      "https://*.fastlylb.net",
      "https://*.akamaized.net",
      "https://*.akamaihd.net",
      "https://*.b-cdn.net",
      "https://*.digitaloceanspaces.com",
      "https://*.nyc3.digitaloceanspaces.com",
      "https://*.nyc3.cdn.digitaloceanspaces.com",
      "https://*.backblazeb2.com",
      "https://*.f002.backblazeb2.com",
      "https://*.deno.dev",
      "https://*.railway.app",
      "https://*.replit.app",
      "https://*.replit.dev",
      "https://*.hf.space",
      "https://*.ngrok.io",
      "https://*.ngrok-free.app",
      "https://*.trycloudflare.com",
      "https://*.duckdns.org",
      "https://*.ddns.net",
      "https://*.no-ip.org",
      "https://*.tumblr.com",
      "https://*.blogspot.com",
      "https://*.wordpress.com",
      "https://*.notion.site",
      "https://*.glitch.me",
      "https://*.surge.sh",
      "https://*.carrd.co",
      "https://*.neocities.org",
      "https://*.pythonanywhere.com",
      "https://*.jsdelivr.net",
      "https://*.unpkg.com",
      "https://*.localhost",
      "https://*.local",
      "https://*.internal",
      "https://*.home.arpa",
      "https://*.*.tenor.com",
      "https://media*.tenor.com",
      "https://*tenor.com",
      "https://media.*.com",
      "https://*.tenor.com:443",
      "https://*.tenor.com/",
      "https://*.tenor.com/path",
      "https://*.TENOR.COM",
      "http://*.tenor.com",
      "https://*.8.8.8",
      "https://*.127.0.0.1",
      "*.tenor.com",
    ]) {
      expect(normalizeTrustedRemoteGifOrigin(badWildcard), badWildcard).toBeNull();
    }

    // Settings input helper accepts shorthand and normalizes case/optional trailing slash.
    expect(parseTrustedRemoteGifOriginInput("*.tenor.com")).toBe("https://*.tenor.com");
    expect(parseTrustedRemoteGifOriginInput("  *.GIPHY.COM/  ")).toBe("https://*.giphy.com");
    expect(parseTrustedRemoteGifOriginInput("https://*.klipy.com")).toBe("https://*.klipy.com");
    expect(parseTrustedRemoteGifOriginInput("gifdb.com")).toBe("https://gifdb.com");
    expect(parseTrustedRemoteGifOriginInput("https://GIFDB.COM/")).toBe("https://gifdb.com");
    expect(parseTrustedRemoteGifOriginInput("alice.github.io")).toBe("https://alice.github.io");
    expect(parseTrustedRemoteGifOriginInput("*.github.io")).toBeNull();
    expect(parseTrustedRemoteGifOriginInput("*.s3.us-east-1.amazonaws.com")).toBeNull();
    expect(parseTrustedRemoteGifOriginInput("http://*.tenor.com")).toBeNull();
    expect(parseTrustedRemoteGifOriginInput("*.com")).toBeNull();
    expect(parseTrustedRemoteGifOriginInput("*.co.uk")).toBeNull();
    expect(parseTrustedRemoteGifOriginInput("*.tenor.com/foo")).toBeNull();
    expect(parseTrustedRemoteGifOriginInput("*.tenor.com:8443")).toBeNull();

    // Matching enforces a single left-most DNS label (no multi-label depth, no suffix confusion, no apex match).
    const rules = ["https://*.tenor.com", "https://*.cdn.example.co.uk", "https://gifdb.com"];
    expect(isTrustedRemoteGifOriginMatch(rules, "https://media.tenor.com")).toBe(true);
    expect(isTrustedRemoteGifOriginMatch(rules, "https://media1.tenor.com")).toBe(true);
    expect(isTrustedRemoteGifOriginMatch(rules, "https://c.tenor.com")).toBe(true);
    expect(isTrustedRemoteGifOriginMatch(rules, "https://a.b.tenor.com")).toBe(false);
    expect(isTrustedRemoteGifOriginMatch(rules, "https://img1.cdn.example.co.uk")).toBe(true);
    expect(isTrustedRemoteGifOriginMatch(rules, "https://a.b.cdn.example.co.uk")).toBe(false);
    expect(isTrustedRemoteGifOriginMatch(rules, "https://gifdb.com")).toBe(true);
    expect(isTrustedRemoteGifOriginMatch(rules, "https://tenor.com")).toBe(false);
    expect(isTrustedRemoteGifOriginMatch(rules, "https://eviltenor.com")).toBe(false);
    expect(isTrustedRemoteGifOriginMatch(rules, "https://sub.gifdb.com")).toBe(false);
    expect(isTrustedRemoteGifOriginMatch(rules, "https://*.tenor.com")).toBe(false);
    // Even if a raw unnormalized list contains a blocked multi-tenant wildcard, matching refuses it.
    expect(isTrustedRemoteGifOriginMatch(["https://*.github.io"], "https://alice.github.io")).toBe(false);

    // Previously persisted multi-tenant wildcards are pruned on rehydration.
    const pruned = createTrustedRemoteGifOriginsStore(
      memoryStorage({
        [TRUSTED_REMOTE_GIF_ORIGINS_STORAGE_KEY]: JSON.stringify({
          version: 1,
          state: {
            originsByAccount: {
              alice: [
                "https://*.tenor.com",
                "https://*.github.io",
                "https://*.s3.us-east-1.amazonaws.com",
                "https://alice.github.io",
              ],
            },
          },
        }),
      }),
    );
    expect(pruned.getState().originsByAccount).toEqual({
      alice: ["https://*.tenor.com", "https://alice.github.io"],
    });

    const store = createTrustedRemoteGifOriginsStore(memoryStorage());
    store.getState().trustOrigin("alice", "https://*.giphy.com");
    expect(store.getState().isOriginTrusted("alice", "https://media0.giphy.com")).toBe(true);
    expect(store.getState().isOriginTrusted("alice", "https://media4.giphy.com")).toBe(true);
    expect(store.getState().isOriginTrusted("alice", "https://giphy.com")).toBe(false);
    expect(store.getState().isOriginTrusted("alice", "https://notgiphy.com")).toBe(false);
    expect(store.getState().isOriginTrusted("alice", "https://*.giphy.com")).toBe(true);

    // Revoking an exact subdomain does not silently remove the wildcard rule; revoking wildcard does.
    store.getState().revokeOrigin("alice", "https://media0.giphy.com");
    expect(store.getState().isOriginTrusted("alice", "https://media0.giphy.com")).toBe(true);
    store.getState().revokeOrigin("alice", "https://*.giphy.com");
    expect(store.getState().originsByAccount).toEqual({});
  });
});
