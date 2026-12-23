import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { AppUpdater } from "electron-updater";
import type { ProviderRuntimeOptions } from "electron-updater/out/providers/Provider";
import { targets, type ReleasePlatform } from "../shared/desktop-release.cjs";
import { desktopReleaseProvider } from "./desktop-update-provider";

afterEach(() => vi.unstubAllGlobals());
it("aborts the release metadata request when the background check is canceled", async () => {
  const controller = new AbortController();
  const fetch = vi.fn((_url: string, { signal }: { signal: AbortSignal }) => new Promise<Response>((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  vi.stubGlobal("fetch", fetch);
  const Class = desktopReleaseProvider("org/dist", "linux", "", vi.fn(), () => controller.signal);
  const provider = new Class({}, {} as AppUpdater, {} as ProviderRuntimeOptions);
  const checking = provider.getLatestVersion();
  controller.abort(new Error("disabled"));
  await expect(checking).rejects.toThrow("disabled");
  expect(fetch).toHaveBeenCalledOnce();
});

it.each<ReleasePlatform>(["linux", "win32", "darwin"])(
  "resolves latest once and binds the Ed25519-signed %s manifest, download URI and size to that tag",
  async (platform) => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const key = publicKey.export({ format: "der", type: "spki" }).toString("base64");
    const target = targets[platform];
    const name = "Tungstn-1.0.1-" + target.suffix;
    const base = "https://github.com/org/dist/releases/download/v1.0.1/";
    const sha512 = createHash("sha512").update("pkg").digest("base64");
    const manifest = JSON.stringify({ version: "1.0.1", path: name, sha512, files: [{ url: name, size: 3, sha512 }] });
    const signature = sign(null, Buffer.from(manifest), privateKey);
    const assets = [name, target.manifest, target.manifest + ".sig"].map(asset => ({
      name: asset,
      size: asset === name ? 3 : 64,
      browser_download_url: base + asset,
    }));
    const latest = { immutable: true, tag_name: "v1.0.1", prerelease: false, draft: false, assets };
    const fetch = vi.fn(async (url: string) => {
      if (url === "https://api.github.com/repos/org/dist/releases/latest") return new Response(JSON.stringify(latest));
      if (url === base + target.manifest) return new Response(manifest);
      if (url === base + target.manifest + ".sig") return new Response(new Uint8Array(signature));
      throw new Error("Unpinned request");
    });
    vi.stubGlobal("fetch", fetch);
    const Class = desktopReleaseProvider("org/dist", platform, key, vi.fn());
    const provider = new Class({}, {} as AppUpdater, {} as ProviderRuntimeOptions);
    expect(provider.resolveFiles(await provider.getLatestVersion())[0].url.href).toBe(base + name);
    expect(fetch).toHaveBeenCalledTimes(3);

    assets[0].size++;
    await expect(provider.getLatestVersion()).rejects.toThrow("size");
    assets[0].size--;

    signature[0] ^= 1;
    await expect(provider.getLatestVersion()).rejects.toThrow("signature");
    signature[0] ^= 1;

    const sigAsset = assets.pop()!;
    await expect(provider.getLatestVersion()).rejects.toThrow("Missing release asset");
    assets.push(sigAsset);
  },
);
