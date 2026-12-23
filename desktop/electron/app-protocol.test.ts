import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "electron";

const mocks = vi.hoisted(() => ({
  netFetch: vi.fn(),
}));

vi.mock("electron", () => ({
  net: { fetch: mocks.netFetch },
}));

import { registerAppProtocol, rendererAssetHandler } from "./app-protocol";
import { rendererCsp } from "./renderer-csp";
import { APP_SCHEME } from "./security";

describe("app-protocol", () => {
  let rootDir: string;
  let distDir: string;

  beforeEach(() => {
    mocks.netFetch.mockReset();
    rootDir = mkdtempSync(path.join(os.tmpdir(), "tungstn-app-protocol-"));
    distDir = path.join(rootDir, "dist");
    mkdirSync(path.join(distDir, "assets"), { recursive: true });
    mkdirSync(path.join(distDir, "chiptune3"), { recursive: true });
    mkdirSync(path.join(distDir, "usercontent"), { recursive: true });
    writeFileSync(path.join(distDir, "index.html"), "<!doctype html><title>App</title>");
    writeFileSync(path.join(distDir, "login-shader.html"), "<!doctype html><canvas></canvas>");
    writeFileSync(path.join(distDir, "storage-migration.html"), "<!doctype html>");
    writeFileSync(path.join(distDir, "secret.txt"), "not-a-bundled-root-document");
    writeFileSync(path.join(distDir, "assets", "bundle.js"), "console.log('ok');");
    writeFileSync(path.join(distDir, "chiptune3", "worklet.js"), "// worklet");
    writeFileSync(path.join(distDir, "usercontent", "index.html"), "<!doctype html>");
    writeFileSync(path.join(rootDir, "outside.txt"), "outside-dist");
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it("serves bundled root documents and assets with strict CSP and nosniff headers", async () => {
    const fetchFile = vi.fn(async (_url: string, init?: RequestInit) => (
      new Response(init?.method === "HEAD" ? null : "ok", {
        status: init?.headers && "Range" in init.headers ? 206 : 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      })
    ));
    const handler = rendererAssetHandler(distDir, fetchFile as unknown as typeof fetch);
    const navHeaders = {
      "Sec-Fetch-Site": "none",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Dest": "document",
    };
    const sameOriginHeaders = { "Sec-Fetch-Site": "same-origin" };

    const indexResponse = await handler(new Request("tungstn-app://renderer/index.html", { headers: navHeaders }));
    expect(indexResponse.status).toBe(200);
    expect(indexResponse.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(indexResponse.headers.get("Content-Security-Policy")).toBe(rendererCsp);
    expect(indexResponse.headers.get("Referrer-Policy")).toBe("same-origin");

    const shaderResponse = await handler(new Request("tungstn-app://renderer/login-shader.html", { headers: sameOriginHeaders }));
    expect(shaderResponse.status).toBe(200);
    expect(shaderResponse.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(shaderResponse.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(shaderResponse.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'self'");
    expect(shaderResponse.headers.get("Referrer-Policy")).toBe("no-referrer");

    const migrationResponse = await handler(new Request("tungstn-app://renderer/storage-migration.html", { headers: navHeaders }));
    expect(migrationResponse.status).toBe(200);
    expect(migrationResponse.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    expect(migrationResponse.headers.get("Referrer-Policy")).toBe("no-referrer");

    const assetResponse = await handler(new Request("tungstn-app://renderer/assets/bundle.js", {
      method: "HEAD",
      headers: { ...sameOriginHeaders, Range: "bytes=0-3" },
    }));
    expect(assetResponse.status).toBe(206);
    expect(assetResponse.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(assetResponse.headers.get("Content-Security-Policy")).toBeNull();
    expect(assetResponse.headers.get("Referrer-Policy")).toBeNull();
    expect(fetchFile).toHaveBeenLastCalledWith(
      expect.stringMatching(/\/dist\/assets\/bundle\.js$/),
      { method: "HEAD", headers: { Range: "bytes=0-3" } },
    );

    const workletResponse = await handler(new Request("tungstn-app://renderer/chiptune3/worklet.js", { headers: sameOriginHeaders }));
    expect(workletResponse.status).toBe(200);
    expect(workletResponse.headers.get("Referrer-Policy")).toBeNull();

    const usercontentResponse = await handler(new Request("tungstn-app://renderer/usercontent/index.html", { headers: sameOriginHeaders }));
    expect(usercontentResponse.status).toBe(200);
    expect(usercontentResponse.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(usercontentResponse.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'self'");
    expect(usercontentResponse.headers.get("Referrer-Policy")).toBe("no-referrer");
  });

  it("rejects traversal, unlisted files, unexpected hosts/schemes/credentials, and non-GET/HEAD methods", async () => {
    const fetchFile = vi.fn();
    const handler = rendererAssetHandler(distDir, fetchFile as unknown as typeof fetch);
    const sameOriginHeaders = { "Sec-Fetch-Site": "same-origin" };

    for (const request of [
      new Request("tungstn-app://renderer/secret.txt", { headers: sameOriginHeaders }),
      new Request("tungstn-app://renderer/../outside.txt", { headers: sameOriginHeaders }),
      new Request("tungstn-app://renderer/%2e%2e/outside.txt", { headers: sameOriginHeaders }),
      new Request("tungstn-app://renderer/assets/../secret.txt", { headers: sameOriginHeaders }),
      new Request("tungstn-app://other/index.html", { headers: sameOriginHeaders }),
      new Request("https://renderer/index.html", { headers: sameOriginHeaders }),
      {
        url: "tungstn-app://user:pass@renderer/index.html",
        method: "GET",
        headers: new Headers(sameOriginHeaders),
      } as unknown as Request,
      new Request("tungstn-app://renderer/index.html", { method: "POST", headers: sameOriginHeaders }),
    ]) {
      const response = await handler(request);
      expect(response.status, request.url).toBe(404);
    }
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it("rejects cross-site, third-party origin, and headerless requests without provenance with 403", async () => {
    const fetchFile = vi.fn();
    const handler = rendererAssetHandler(distDir, fetchFile as unknown as typeof fetch);

    const rejectedHeaders: Array<Record<string, string> | undefined> = [
      undefined,
      { "Sec-Fetch-Site": "none" },
      { "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" },
      { "Sec-Fetch-Site": "cross-site" },
      { "Sec-Fetch-Site": "same-site" },
      { Origin: "https://www.youtube-nocookie.com" },
      { Origin: "https://player.vimeo.com" },
      { Origin: "null" },
    ];
    for (const headers of rejectedHeaders) {
      const response = await handler(new Request("tungstn-app://renderer/index.html", headers ? { headers } : undefined));
      expect(response.status, JSON.stringify(headers)).toBe(403);
    }
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it("registers the renderer asset handler on the APP_SCHEME protocol", () => {
    const handle = vi.fn();
    const session = { protocol: { handle } } as unknown as Session;
    const electronDist = path.join(rootDir, "electron-dist");
    mkdirSync(electronDist, { recursive: true });

    registerAppProtocol(session, electronDist);
    expect(handle).toHaveBeenCalledExactlyOnceWith(APP_SCHEME, expect.any(Function));
  });
});
