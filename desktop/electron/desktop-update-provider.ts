import * as electronUpdater from "electron-updater";
import type { AppUpdater, UpdateInfo } from "electron-updater";
import type { ProviderRuntimeOptions } from "electron-updater/out/providers/Provider";
import { readManifest, stableVersion, targets, type ReleasePlatform } from "../shared/desktop-release.cjs";

interface ReleaseAsset { name: string; size: number; browser_download_url: string }

async function readBytes(url: string, limit: number, cancellation?: AbortSignal): Promise<Buffer> {
  const timeout = AbortSignal.timeout(30_000);
  const signal = cancellation ? AbortSignal.any([timeout, cancellation]) : timeout;
  const response = await fetch(url, { signal, credentials: "omit" });
  if (!response.ok || !response.body) throw new Error("Release request failed");
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("Release response exceeds size limit");
      chunks.push(Buffer.from(value));
    }
  } finally { await reader.cancel(); }
  return Buffer.concat(chunks);
}

export function desktopReleaseProvider(repo: string, platform: ReleasePlatform, key: string, candidate: (version: string) => void,
  checkSignal?: () => AbortSignal | undefined) {
  return class DesktopReleaseProvider extends electronUpdater.Provider<UpdateInfo> {
    constructor(_options: unknown, _updater: AppUpdater, runtime: ProviderRuntimeOptions) {
      super({ ...runtime, isUseMultipleRangeRequest: false });
    }

    async getLatestVersion(): Promise<UpdateInfo> {
      const signal = checkSignal?.();
      const release = JSON.parse((await readBytes("https://api.github.com/repos/" + repo + "/releases/latest", 512 * 1024, signal)).toString());
      const tag = release.tag_name;
      if (release.draft !== false || release.prerelease !== false || release.immutable !== true
        || typeof tag !== "string" || tag[0] !== "v" || !stableVersion(tag.slice(1)) || !Array.isArray(release.assets)) {
        throw new Error("Expected an immutable stable release");
      }
      candidate(tag.slice(1));
      const base = "https://github.com/" + repo + "/releases/download/" + tag + "/";
      const asset = (name: string): ReleaseAsset => {
        const matches = (release.assets as ReleaseAsset[]).filter(item => item.name === name);
        if (matches.length !== 1 || matches[0].browser_download_url !== base + name) throw new Error("Missing release asset");
        return matches[0];
      };
      const name = targets[platform].manifest;
      const [bytes, signature] = await Promise.all([
        readBytes(asset(name).browser_download_url, 64 * 1024, signal),
        readBytes(asset(name + ".sig").browser_download_url, 64, signal),
      ]);
      const info = readManifest(bytes, tag, platform, signature, key);
      const [file] = info.files;
      if (asset(file.url).size !== file.size) throw new Error("Unexpected release asset size");
      return info;
    }

    resolveFiles(info: UpdateInfo) {
      return info.files.map(file => ({
        info: file, url: new URL("https://github.com/" + repo + "/releases/download/v" + info.version + "/" + file.url),
      }));
    }
  };
}
