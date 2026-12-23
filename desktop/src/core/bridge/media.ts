import { commands } from "../../generated/bindings";
import type {
  AuthenticatedGifSearchResponse,
  GifSearchEndpointKind,
  UrlPreview,
} from "../types";
import { invokeCore, unwrap } from "./common";

export async function fetchUrlPreview(
  url: string,
): Promise<UrlPreview | null> {
  return unwrap(await commands.fetchUrlPreview(url));
}

export async function fetchGifSearch(
  clientId: string | null,
  expectedBaseUrl: string,
  endpoint: GifSearchEndpointKind,
): Promise<AuthenticatedGifSearchResponse> {
  return unwrap(
    await commands.fetchGifSearch(clientId, expectedBaseUrl, endpoint),
  );
}

export async function fetchAuthenticatedGifSearch(
  clientId: string,
  expectedBaseUrl: string,
  endpoint: GifSearchEndpointKind,
): Promise<AuthenticatedGifSearchResponse> {
  return unwrap(
    await commands.fetchAuthenticatedGifSearch(clientId, expectedBaseUrl, endpoint),
  );
}

export interface MediaResponse {
  data: string;
  mimeType: string;
}

export async function fetchMedia(clientId: string, url: string): Promise<MediaResponse> {
  return invokeCore<MediaResponse>("fetch_media", { clientId, url });
}

export interface MediaThumbnailRequest {
  animated?: boolean | null;
  clientId: string;
  height: number;
  method?: "scale" | "crop" | null;
  url: string;
  width: number;
}

export async function fetchMediaThumbnail({
  animated = null,
  clientId,
  height,
  method = "scale",
  url,
  width,
}: MediaThumbnailRequest): Promise<MediaResponse> {
  return invokeCore<MediaResponse>("fetch_media_thumbnail", {
    animated,
    clientId,
    height,
    method,
    url,
    width,
  });
}

export async function fetchMediaSource(
  clientId: string,
  sourceJson: string,
): Promise<MediaResponse> {
  return invokeCore<MediaResponse>("fetch_media_source", { clientId, sourceJson });
}
