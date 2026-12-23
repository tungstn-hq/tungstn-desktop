/**
 * Visual foundations shared by modal adapters.
 *
 * Dialog and AlertDialog retain their own Radix semantics and layout, while
 * consuming the same overlay, surface, motion-duration, and focus policy.
 */
export const modalOverlayClassName =
  "fixed inset-0 z-50 bg-black/60 backdrop-blur-sm duration-200";

export const modalSurfaceClassName =
  "rounded-2xl border border-border bg-card text-card-foreground shadow-2xl duration-200 outline-none";
