import { panelKeys } from "./panel-shortcuts";
import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

interface PanelResizeHandleProps {
  edge: "left" | "right" | "bottom";
  label: string;
  min: number;
  max: number;
  maxParentFraction?: number;
  storageKey: string;
  collapsed?: boolean;
  collapseThreshold?: number;
  expandThreshold?: number;
  onCollapse?: () => void;
  onExpand?: () => void;
  onToggle?: () => void;
  className?: string;
}

const DEFAULT_COLLAPSE_THRESHOLD = 64;
const DEFAULT_EXPAND_THRESHOLD = 24;

type DragMode = "resize" | "collapsed-in-drag" | "expand" | "expanded-in-drag";

interface DragState {
  id: number;
  start: number;
  size: number;
  initialStyleSize: string;
  mode: DragMode;
}

/** The parent panel consumes --panel-size, falling back to its fluid default. */
export function PanelResizeHandle({
  edge,
  label,
  min,
  max,
  maxParentFraction,
  storageKey,
  collapsed,
  collapseThreshold,
  expandThreshold,
  onCollapse,
  onExpand,
  onToggle,
  className,
}: PanelResizeHandleProps) {
  const handle = useRef<HTMLButtonElement>(null);
  const drag = useRef<DragState | null>(null);
  const dragged = useRef(false);
  const [size, setSize] = useState<number>();
  const [parentLimit, setParentLimit] = useState(max);
  const vertical = edge === "bottom";
  const direction = edge === "left" ? -1 : 1;
  const effectiveCollapseThreshold = collapseThreshold ?? Math.min(DEFAULT_COLLAPSE_THRESHOLD, Math.floor(min / 2));
  const effectiveExpandThreshold = expandThreshold ?? DEFAULT_EXPAND_THRESHOLD;
  const coordinate = (event: PointerEvent) => vertical ? event.clientY : event.clientX;
  const maximum = () => {
    if (vertical) return Math.min(max, Math.round(window.innerHeight * 0.4));
    if (maxParentFraction) {
      const parentWidth = handle.current?.parentElement?.parentElement?.getBoundingClientRect().width ?? 0;
      if (parentWidth > 0) {
        return Math.min(max, Math.round(parentWidth * maxParentFraction));
      }
    }
    return Math.min(max, parentLimit);
  };

  useLayoutEffect(() => {
    const panel = handle.current?.parentElement;
    if (!panel) return;
    const saved = Number(localStorage.getItem(storageKey));
    if (saved >= min && saved <= max) panel.style.setProperty("--panel-size", `${saved}px`);
    const measure = () => {
      const rect = panel.getBoundingClientRect();
      setSize(Math.round(vertical ? rect.height : rect.width));
      if (maxParentFraction && panel.parentElement) {
        const parentWidth = panel.parentElement.getBoundingClientRect().width;
        if (parentWidth > 0) {
          setParentLimit(Math.round(parentWidth * maxParentFraction));
        }
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    if (maxParentFraction && panel.parentElement) observer.observe(panel.parentElement);
    return () => observer.disconnect();
  }, [min, max, maxParentFraction, storageKey, vertical]);

  function resize(value: number) {
    const limit = maximum();
    const pixels = Math.min(maxParentFraction ? Math.max(min, limit) : limit, Math.max(min, Math.round(value)));
    handle.current?.parentElement?.style.setProperty("--panel-size", `${pixels}px`);
    setSize(Math.min(limit, pixels));
    return pixels;
  }

  function restorePanelStyleSize(panel: HTMLElement, initialStyleSize: string) {
    if (initialStyleSize) {
      panel.style.setProperty("--panel-size", initialStyleSize);
    } else {
      panel.style.removeProperty("--panel-size");
    }
  }

  function endDrag(event: PointerEvent<HTMLButtonElement>) {
    const active = drag.current;
    if (active?.id !== event.pointerId) return;
    const panel = event.currentTarget.parentElement!;
    if (dragged.current && active.mode === "resize") {
      const value = parseFloat(panel.style.getPropertyValue("--panel-size"));
      if (Number.isFinite(value)) localStorage.setItem(storageKey, String(value));
    }
    delete panel.dataset.resizing;
    drag.current = null;
  }

  return <Button
    type="button"
    size="inline" variant="rail"
    ref={handle}
    role={collapsed ? undefined : "separator"}
    aria-label={label}
    aria-orientation={collapsed ? undefined : vertical ? "horizontal" : "vertical"}
    aria-valuemin={collapsed ? undefined : Math.min(min, size ?? min)}
    aria-valuemax={collapsed ? undefined : maximum()}
    aria-valuenow={collapsed ? undefined : size}
    data-slot={onToggle ? "sidebar-rail" : "panel-resize-handle"}
    className={cn(
      "absolute z-20 flex touch-none items-center justify-center outline-none hover:after:bg-border active:after:bg-border focus-visible:after:bg-ring",
      vertical
        ? "inset-x-0 -bottom-[7px] h-[13px] cursor-ns-resize after:h-[3px] after:w-full"
        : "inset-y-0 w-[13px] cursor-ew-resize after:h-full after:w-[3px]",
      edge === "right" && "-right-[7px]",
      edge === "left" && "-left-[7px]",
      className,
    )}
    onPointerDown={(event) => {
      if (!event.isPrimary || event.button !== 0) return;
      dragged.current = false;
      if (collapsed && !onExpand) return;
      const panel = event.currentTarget.parentElement!;
      const rect = panel.getBoundingClientRect();
      drag.current = {
        id: event.pointerId,
        start: coordinate(event),
        size: vertical ? rect.height : rect.width,
        initialStyleSize: panel.style.getPropertyValue("--panel-size"),
        mode: collapsed ? "expand" : "resize",
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    }}
    onPointerMove={(event) => {
      const active = drag.current;
      if (!active || active.id !== event.pointerId) return;
      const panel = event.currentTarget.parentElement!;
      const distance = coordinate(event) - active.start;
      const signedDelta = direction * distance;

      if (active.mode === "expand") {
        if (!dragged.current && Math.abs(distance) < 3) return;
        dragged.current = true;
        if (signedDelta < effectiveExpandThreshold) return;
        active.mode = "expanded-in-drag";
        onExpand?.();
        return;
      }

      if (active.mode === "expanded-in-drag") {
        if (onCollapse && signedDelta <= 0) {
          restorePanelStyleSize(panel, active.initialStyleSize);
          delete panel.dataset.resizing;
          active.mode = "expand";
          onCollapse();
          return;
        }
        const cursorSize = active.size + signedDelta;
        const limit = maximum();
        const upper = maxParentFraction ? Math.max(min, limit) : limit;
        const savedSize = parseFloat(active.initialStyleSize);
        const clampedSaved = Number.isFinite(savedSize)
          ? Math.min(upper, Math.max(min, savedSize))
          : undefined;
        const rect = panel.getBoundingClientRect();
        const currentPanelSize = vertical ? rect.height : rect.width;
        const expandedEdge = clampedSaved ?? Math.min(upper, Math.max(min, currentPanelSize));
        if (cursorSize >= expandedEdge) {
          const resized = resize(cursorSize);
          active.mode = "resize";
          active.start = active.start + direction * (resized - active.size);
          active.size = resized;
          panel.dataset.resizing = "true";
        }
        return;
      }

      if (active.mode === "collapsed-in-drag") {
        const collapsePoint = Math.min(min, active.size) - effectiveCollapseThreshold;
        const rawSize = active.size + signedDelta;
        if (onExpand && rawSize >= collapsePoint + effectiveExpandThreshold) {
          active.mode = "resize";
          panel.dataset.resizing = "true";
          onExpand();
          resize(rawSize);
        }
        return;
      }

      if (!dragged.current && Math.abs(distance) < 3) return;
      dragged.current = true;
      const rawSize = active.size + signedDelta;
      if (
        onCollapse
        && signedDelta < 0
        && rawSize <= Math.min(min, active.size) - effectiveCollapseThreshold
      ) {
        restorePanelStyleSize(panel, active.initialStyleSize);
        delete panel.dataset.resizing;
        if (onExpand) {
          active.mode = "collapsed-in-drag";
        } else {
          drag.current = null;
          if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
        }
        onCollapse();
        return;
      }
      panel.dataset.resizing = "true";
      resize(rawSize);
    }}
    onPointerUp={endDrag}
    onLostPointerCapture={endDrag}
    onPointerCancel={endDrag}
    onClick={(event) => {
      if (!dragged.current || event.detail === 0) {
        if (collapsed && onExpand && !onToggle) {
          onExpand();
        } else {
          onToggle?.();
        }
      }
      dragged.current = false;
    }}
    onKeyDown={(event) => {
      if (collapsed) return;
      const rect = event.currentTarget.parentElement!.getBoundingClientRect();
      const current = vertical ? rect.height : rect.width;
      let next: number;
      if (event.key === panelKeys.min) next = min;
      else if (event.key === panelKeys.max) next = maximum();
      else if (event.key === (vertical ? "ArrowDown" : "ArrowRight")) next = current + direction * 8;
      else if (event.key === (vertical ? "ArrowUp" : "ArrowLeft")) next = current - direction * 8;
      else return;
      event.preventDefault();
      localStorage.setItem(storageKey, String(resize(next)));
    }}
  />;
}
