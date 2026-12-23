import type {
  LoadRemoteAnimatedImageOptions,
  RemoteAnimatedImageFailureReason,
  RemoteAnimatedImageMimeType,
  RemoteAnimatedImageResult,
} from "../../../electron/preload-api";
import { getElectronApi } from "./electron-api";

export type {
  LoadRemoteAnimatedImageOptions,
  RemoteAnimatedImageFailureReason,
  RemoteAnimatedImageMimeType,
  RemoteAnimatedImageResult,
};

export type RemoteAnimatedImageLoader = (
  url: string,
  options?: LoadRemoteAnimatedImageOptions,
) => Promise<RemoteAnimatedImageResult>;

export function getRemoteAnimatedImageLoader(): RemoteAnimatedImageLoader | null {
  const api = getElectronApi();
  if (typeof api?.loadRemoteAnimatedImage !== "function") return null;
  return (url, options) => (
    options === undefined
      ? api.loadRemoteAnimatedImage(url)
      : api.loadRemoteAnimatedImage(url, options)
  );
}
