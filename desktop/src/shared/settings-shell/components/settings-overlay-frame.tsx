import { useEffect, useRef, type ReactNode } from "react";
import { cn } from "@/lib/utils";

interface SettingsOverlayFrameProps {
  children: ReactNode;
  closing: boolean;
  label: string;
}

export function SettingsOverlayFrame({
  children,
  closing,
  label,
}: SettingsOverlayFrameProps) {
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    restoreFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

    return () => {
      const restoreFocusTarget = restoreFocusRef.current;
      if (restoreFocusTarget?.isConnected) {
        restoreFocusTarget.focus({ preventScroll: true });
      }
    };
  }, []);

  return (
    <section
      aria-label={label}
      aria-modal="true"
      className={cn(
        "absolute inset-x-2 bottom-2 top-0 z-40 overflow-hidden rounded-sm border border-border/60 bg-background shadow-xs",
        closing ? "settings-exit" : "settings-enter",
      )}
      data-settings-overlay
      data-shortcut-scope="modal"
      role="dialog"
    >
      {children}
    </section>
  );
}
