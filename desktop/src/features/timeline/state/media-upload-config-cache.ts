import type { MediaUploadConfig } from "@/generated/bindings";

const mediaUploadConfigByClient = new Map<string, MediaUploadConfig>();
const clientCacheGenerations = new Map<string, number>();
let globalCacheGeneration = 0;

export function getCachedMediaUploadConfig(clientId: string): MediaUploadConfig | null {
  return mediaUploadConfigByClient.get(clientId) ?? null;
}

export function setCachedMediaUploadConfig(clientId: string, config: MediaUploadConfig): void {
  mediaUploadConfigByClient.set(clientId, config);
}

export function clearMediaUploadConfigCache(clientId?: string): void {
  if (clientId === undefined) {
    mediaUploadConfigByClient.clear();
    clientCacheGenerations.clear();
    globalCacheGeneration += 1;
    return;
  }
  mediaUploadConfigByClient.delete(clientId);
  clientCacheGenerations.set(clientId, (clientCacheGenerations.get(clientId) ?? 0) + 1);
}

export async function resolveMediaUploadConfig(
  clientId: string,
  fetchConfig: () => Promise<MediaUploadConfig>,
): Promise<MediaUploadConfig | null> {
  const globalGeneration = globalCacheGeneration;
  const clientGeneration = clientCacheGenerations.get(clientId) ?? 0;
  try {
    const config = await fetchConfig();
    if (
      globalCacheGeneration === globalGeneration
      && (clientCacheGenerations.get(clientId) ?? 0) === clientGeneration
    ) {
      mediaUploadConfigByClient.set(clientId, config);
    }
    return config;
  } catch (error) {
    console.warn("Failed to load media upload config", error);
    return mediaUploadConfigByClient.get(clientId) ?? null;
  }
}
