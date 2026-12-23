import { Skeleton } from "@/components/ui/skeleton";
import { getMediaFrameStyle } from "./media-layout";

export function MediaPlaceholder({
  alt,
  box,
}: {
  alt: string;
  box: { w: number; h: number };
}) {
  return (
    <Skeleton
      aria-label={alt}
      className="rounded-lg border border-border/60"
      data-timeline-media-placeholder="true"
      role="img"
      style={getMediaFrameStyle(box)}
    />
  );
}
