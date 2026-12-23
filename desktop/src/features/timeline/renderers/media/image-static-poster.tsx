import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CanvasHTMLAttributes,
  type CSSProperties,
} from "react";
import { computeConstrainedSize } from "./media-layout";

interface CanvasPoster {
  canvas: HTMLCanvasElement;
  h: number;
  w: number;
}

function getLoadedImageDimensions(
  image: HTMLImageElement,
  intrinsicWidth?: number | null,
  intrinsicHeight?: number | null,
): { h: number; w: number } | null {
  const naturalWidth = image.naturalWidth || intrinsicWidth || image.width;
  const naturalHeight = image.naturalHeight || intrinsicHeight || image.height;
  if (!naturalWidth || !naturalHeight) return null;
  return { w: naturalWidth, h: naturalHeight };
}

function drawStaticPosterCanvas(
  image: HTMLImageElement,
  intrinsicWidth?: number | null,
  intrinsicHeight?: number | null,
): CanvasPoster | null {
  const dimensions = getLoadedImageDimensions(image, intrinsicWidth, intrinsicHeight);
  if (!dimensions) return null;

  const box = computeConstrainedSize(dimensions.w, dimensions.h);
  const canvas = document.createElement("canvas");
  canvas.width = box.w;
  canvas.height = box.h;

  const context = canvas.getContext("2d");
  if (!context) return null;

  context.drawImage(image, 0, 0, box.w, box.h);
  return { canvas, w: box.w, h: box.h };
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    try {
      canvas.toBlob((blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error("Unable to encode image poster"));
        }
      }, type);
    } catch (error) {
      reject(error);
    }
  });
}

export function useGeneratedStaticImagePoster({
  enabled,
  intrinsicHeight,
  intrinsicWidth,
  src,
}: {
  enabled: boolean;
  intrinsicHeight?: number | null;
  intrinsicWidth?: number | null;
  src: string;
}) {
  const [state, setState] = useState<{
    canvasPoster: CanvasPoster | null;
    failed: boolean;
    posterUrl: string | null;
  }>({ canvasPoster: null, failed: false, posterUrl: null });
  const canvasPosterRef = useRef<CanvasPoster | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const posterKeyRef = useRef<string | null>(null);
  const pendingRevokeRef = useRef<number | null>(null);

  const clearPendingRevoke = useCallback(() => {
    if (pendingRevokeRef.current == null) return;
    window.clearTimeout(pendingRevokeRef.current);
    pendingRevokeRef.current = null;
  }, []);

  const revokeCurrentObjectUrl = useCallback(() => {
    clearPendingRevoke();
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
    }
    objectUrlRef.current = null;
    canvasPosterRef.current = null;
    posterKeyRef.current = null;
  }, [clearPendingRevoke]);

  const releasePosterAfterUnmount = useCallback(() => {
    const currentObjectUrl = objectUrlRef.current;
    const currentCanvasPoster = canvasPosterRef.current;
    if (!currentObjectUrl && !currentCanvasPoster) return;

    pendingRevokeRef.current = window.setTimeout(() => {
      const objectUrlStillCurrent = currentObjectUrl && objectUrlRef.current === currentObjectUrl;
      const canvasStillCurrent = currentCanvasPoster && canvasPosterRef.current === currentCanvasPoster;
      if (!objectUrlStillCurrent && !canvasStillCurrent) return;

      if (objectUrlStillCurrent && currentObjectUrl) {
        URL.revokeObjectURL(currentObjectUrl);
        objectUrlRef.current = null;
      }
      if (canvasStillCurrent) {
        canvasPosterRef.current = null;
      }
      posterKeyRef.current = null;
    }, 0);
  }, []);

  useEffect(() => {
    clearPendingRevoke();

    if (!enabled) {
      revokeCurrentObjectUrl();
      setState({ canvasPoster: null, failed: false, posterUrl: null });
      return;
    }

    const posterKey = `${src}\n${intrinsicWidth ?? ""}\n${intrinsicHeight ?? ""}`;
    if (posterKeyRef.current === posterKey) {
      if (objectUrlRef.current) {
        setState({ canvasPoster: null, failed: false, posterUrl: objectUrlRef.current });
        return releasePosterAfterUnmount;
      }
      if (canvasPosterRef.current) {
        setState({ canvasPoster: canvasPosterRef.current, failed: false, posterUrl: null });
        return releasePosterAfterUnmount;
      }
    }

    if (posterKeyRef.current !== posterKey) {
      revokeCurrentObjectUrl();
      posterKeyRef.current = posterKey;
    }

    let cancelled = false;
    const pendingImages = new Set<HTMLImageElement>();

    const loadImage = (crossOrigin: "anonymous" | null): Promise<HTMLImageElement> => (
      new Promise((resolve, reject) => {
        const image = new Image();
        pendingImages.add(image);
        if (crossOrigin) image.crossOrigin = crossOrigin;
        const cleanup = () => {
          pendingImages.delete(image);
          image.onload = null;
          image.onerror = null;
        };
        image.onload = () => {
          cleanup();
          resolve(image);
        };
        image.onerror = () => {
          cleanup();
          reject(new Error("Unable to load image poster"));
        };
        image.src = src;
      })
    );

    setState({ canvasPoster: null, failed: false, posterUrl: null });

    void (async () => {
      try {
        const image = await loadImage("anonymous");
        if (cancelled) return;

        const poster = drawStaticPosterCanvas(image, intrinsicWidth, intrinsicHeight);
        if (!poster) throw new Error("Unable to draw image poster");

        const blob = await canvasToBlob(poster.canvas, "image/png");
        if (cancelled) return;

        const nextObjectUrl = URL.createObjectURL(blob);
        if (objectUrlRef.current && objectUrlRef.current !== nextObjectUrl) {
          URL.revokeObjectURL(objectUrlRef.current);
        }
        objectUrlRef.current = nextObjectUrl;
        canvasPosterRef.current = null;
        posterKeyRef.current = posterKey;
        setState({ canvasPoster: null, failed: false, posterUrl: nextObjectUrl });
        return;
      } catch {
        // Some remote hosts allow image display but reject CORS image loads.
        // In that case, draw a display-only canvas still. The canvas may be
        // tainted, so it must not be exported to a Blob or data URL.
      }

      try {
        const image = await loadImage(null);
        if (cancelled) return;

        const poster = drawStaticPosterCanvas(image, intrinsicWidth, intrinsicHeight);
        if (!poster) throw new Error("Unable to draw image poster");

        if (objectUrlRef.current) {
          URL.revokeObjectURL(objectUrlRef.current);
          objectUrlRef.current = null;
        }
        canvasPosterRef.current = poster;
        posterKeyRef.current = posterKey;
        setState({ canvasPoster: poster, failed: false, posterUrl: null });
      } catch {
        if (!cancelled) setState({ canvasPoster: null, failed: true, posterUrl: null });
      }
    })();

    return () => {
      cancelled = true;
      for (const image of pendingImages) {
        image.onload = null;
        image.onerror = null;
        image.removeAttribute("src");
      }
      releasePosterAfterUnmount();
    };
  }, [
    clearPendingRevoke,
    enabled,
    intrinsicHeight,
    intrinsicWidth,
    releasePosterAfterUnmount,
    revokeCurrentObjectUrl,
    src,
  ]);

  return state;
}

export function CanvasPosterImage({
  alt,
  className,
  poster,
  style,
  ...canvasProps
}: {
  alt: string;
  className: string;
  poster: CanvasPoster;
  style?: CSSProperties;
  [key: `data-${string}`]: string | undefined;
} & Omit<CanvasHTMLAttributes<HTMLCanvasElement>, "children" | "className" | "style">) {
  const canvasRef = useCallback((canvas: HTMLCanvasElement | null) => {
    if (!canvas) return;
    canvas.width = poster.w;
    canvas.height = poster.h;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, poster.w, poster.h);
    context.drawImage(poster.canvas, 0, 0, poster.w, poster.h);
  }, [poster]);

  return (
    <canvas
      {...canvasProps}
      ref={canvasRef}
      aria-label={alt}
      className={`object-contain ${className}`}
      data-timeline-canvas-poster="true"
      role="img"
      style={style}
    />
  );
}
