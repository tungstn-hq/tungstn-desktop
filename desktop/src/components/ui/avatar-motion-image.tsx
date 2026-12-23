import * as React from "react";

import { cn } from "@/lib/utils";
import { avatarCache } from "@/shared/avatar-cache";

export function AvatarMotionImage({ src }: { src: string }) {
  const [loadedSrc, setLoadedSrc] = React.useState<string | null>(
    () => avatarCache.get(src) === "ok" ? src : null,
  );
  const [failedSrc, setFailedSrc] = React.useState<string | null>(
    () => avatarCache.get(src) === "error" ? src : null,
  );

  if (failedSrc === src || avatarCache.get(src) === "error") {
    return null;
  }

  const ready = loadedSrc === src || avatarCache.get(src) === "ok";

  return (
    <img
      data-slot="avatar-motion-image"
      src={src}
      alt=""
      aria-hidden
      draggable={false}
      decoding="async"
      fetchPriority="low"
      onLoad={() => {
        avatarCache.markOk(src);
        setLoadedSrc(src);
      }}
      onError={() => {
        avatarCache.markError(src);
        setFailedSrc(src);
        setLoadedSrc((loadedUrl) => loadedUrl === src ? null : loadedUrl);
      }}
      className={cn(
        "pointer-events-none absolute inset-0 z-[1] aspect-square size-full rounded-[inherit] bg-inherit object-cover transition-opacity duration-100",
        ready ? "opacity-100" : "opacity-0",
      )}
    />
  );
}
