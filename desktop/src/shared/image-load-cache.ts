type ImageLoadStatus = "loading" | "ok" | "error";

const imageStatus = new Map<string, ImageLoadStatus>();
const retainedImages = new Map<string, HTMLImageElement>();

export function getImageLoadStatus(url: string): ImageLoadStatus | undefined {
  return imageStatus.get(url);
}

export function markImageLoaded(url: string): void {
  imageStatus.set(url, "ok");
}

export function markImageLoadFailed(url: string): void {
  imageStatus.set(url, "error");
  retainedImages.delete(url);
}

export function preloadImage(url: string): void {
  if (!url || imageStatus.get(url) === "ok" || imageStatus.get(url) === "loading") return;
  if (typeof Image === "undefined") return;

  imageStatus.set(url, "loading");
  const image = new Image();
  image.decoding = "async";
  retainedImages.set(url, image);
  image.onload = () => {
    imageStatus.set(url, "ok");
  };
  image.onerror = () => {
    markImageLoadFailed(url);
  };
  image.src = url;
}
