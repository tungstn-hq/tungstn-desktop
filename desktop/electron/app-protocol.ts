import { net, type Session } from "electron";
import { readdirSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { APP_HOST, APP_SCHEME, isTrustedProtocolRequest, type AppDocumentPolicy } from "./security";
import { rendererCsp } from "./renderer-csp";

const assetDirectories = new Set(["assets", "chiptune3", "usercontent"]);
const rootDocuments = new Set(["index.html", "login-shader.html", "storage-migration.html"]);
const documentCsps = new Map<string, string>([
  ["/index.html", rendererCsp],
  ["/login-shader.html", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"],
  ["/storage-migration.html", "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"],
  ["/usercontent/index.html", "default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"],
]);

// Only URL paths present in the packaged renderer build can resolve to files.
// In particular, platform path normalization never sees renderer input.
export function rendererAssetHandler(
  dist: string,
  fetchFile = net.fetch.bind(net),
  policy: AppDocumentPolicy = { isDev: false },
) {
  const assets = new Map<string, string>();
  const visit = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      const key = prefix + "/" + encodeURIComponent(entry.name);
      if (entry.isFile() && (prefix || rootDocuments.has(entry.name))) {
        assets.set(key, pathToFileURL(file).href);
      } else if (entry.isDirectory() && (prefix || assetDirectories.has(entry.name))) {
        visit(file, key);
      }
    }
  };
  visit(dist, "");
  return async (request: Request): Promise<Response> => {
    if (!isTrustedProtocolRequest(request, policy, { sameOriginOnly: true })) {
      return new Response(null, { status: 403 });
    }
    const url = new URL(request.url);
    const asset = assets.get(url.pathname);
    if ((request.method !== "GET" && request.method !== "HEAD") || url.protocol !== APP_SCHEME + ":" ||
      url.host !== APP_HOST || url.username || url.password || !asset) {
      return new Response(null, { status: 404 });
    }
    const range = request.headers.get("range");
    const response = await fetchFile(asset, { method: request.method, headers: range ? { Range: range } : {} });
    const headers = new Headers(response.headers);
    headers.set("X-Content-Type-Options", "nosniff");
    const csp = documentCsps.get(url.pathname);
    if (csp) {
      headers.set("Content-Security-Policy", csp);
      // Use same-origin on /index.html so packaged AudioWorklets (chiptune3) and
      // blob: Web Workers retain same-origin Referer provenance at filterless
      // onBeforeRequest while cross-origin requests still omit Referer completely.
      headers.set("Referrer-Policy", url.pathname === "/index.html" ? "same-origin" : "no-referrer");
    }
    return new Response(response.body, { status: response.status, headers });
  };
}

export function registerAppProtocol(session: Session, dirname: string) {
  session.protocol.handle(APP_SCHEME, rendererAssetHandler(path.resolve(dirname, "../dist")));
}
