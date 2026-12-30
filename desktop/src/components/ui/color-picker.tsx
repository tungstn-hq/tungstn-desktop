/**
 * Shared 120fps ColorPickerPopover primitive.
 *
 * Uses pure CSS gradient layers and GPU-composited `translate3d()` thumbs so
 * pointer dragging mutates only DOM refs inside a single coalesced
 * `requestAnimationFrame` per display frame with zero React re-renders.
 */

import * as React from "react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ClipboardEvent,
  type KeyboardEvent,
  type MutableRefObject,
  type PointerEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Check, Palette, Pipette } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import {
  DEFAULT_COLOR_PRESETS,
  DEFAULT_FALLBACK_COLOR,
  FULL_HEX_RE,
  HUE_GRADIENT,
  ROLE_QUICK_COLOR_PRESETS,
  SV_GRADIENT,
  applyColorPickerDragDom,
  applyColorPickerIdleDom,
  computeHsvFromSurfacePoint,
  contrastInkForHex,
  getEyeDropperConstructor,
  hexToHsv,
  hsvToHex,
  normalizeHexColor,
  reconcileHsvWithExternalHex,
  stepHueHsv,
  stepSvHsv,
  type ActiveDrag,
  type ColorPreset,
  type HsvColor,
} from "./color-picker-utils";

export {
  DEFAULT_COLOR_PRESETS,
  ROLE_QUICK_COLOR_PRESETS,
  contrastInkForHex,
  hexToHsv,
  hsvToHex,
  normalizeHexColor,
};
export type { ColorPreset };

export interface ColorSwatchTriggerProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "color"> {
  color: string | null | undefined;
}

export const ColorSwatchTrigger = React.forwardRef<HTMLButtonElement, ColorSwatchTriggerProps>(
  ({ color, className, type = "button", ...props }, ref) => {
    const normalizedColor = color ? normalizeHexColor(color) : null;
    const incomingSlot = (props as Record<string, unknown>)["data-slot"];
    const resolvedSlot =
      typeof incomingSlot === "string" && incomingSlot !== "popover-trigger"
        ? incomingSlot
        : "color-picker-trigger";

    return (
      <Button
        ref={ref}
        type={type}
        variant="outline"
        size="icon"
        className={cn(
          "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-input bg-input/30 shadow-none hover:bg-accent/50",
          className,
        )}
        {...props}
        data-slot={resolvedSlot}
      >
        {normalizedColor ? (
          <span
            aria-hidden="true"
            data-slot="color-picker-trigger-swatch"
            className="size-5 rounded-full ring-1 ring-inset ring-foreground/15"
            style={{ backgroundColor: normalizedColor, forcedColorAdjust: "none" }}
          />
        ) : (
          <Palette
            aria-hidden="true"
            data-slot="color-picker-trigger-empty"
            className="size-4 text-muted-foreground"
          />
        )}
      </Button>
    );
  },
);
ColorSwatchTrigger.displayName = "ColorSwatchTrigger";

export interface ColorPickerPopoverProps {
  value: string | null;
  fallbackColor?: string;
  onChange: (hex: string) => void;
  onPreviewChange?: (hex: string | null) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
  ariaLabel?: string;
  trigger?: ReactElement;
  presets?: readonly ColorPreset[];
  footerNote?: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  align?: "start" | "center" | "end";
  sideOffset?: number;
  collisionPadding?: number;
  modal?: boolean;
  contentClassName?: string;
  triggerClassName?: string;
}

interface ColorPickerBodyProps {
  committedHex: string | null;
  effectiveHex: string;
  hsvRef: MutableRefObject<HsvColor>;
  eyeDropperActiveRef: MutableRefObject<boolean>;
  presets: readonly ColorPreset[];
  footerNote?: ReactNode;
  onChange: (hex: string) => void;
  onPreviewChange?: (hex: string | null) => void;
}

function ColorPickerBody({
  committedHex,
  effectiveHex,
  hsvRef,
  eyeDropperActiveRef,
  presets,
  footerNote,
  onChange,
  onPreviewChange,
}: ColorPickerBodyProps) {
  const { t } = useTranslation();

  const [displayHsv, setDisplayHsv] = useState<HsvColor>(() =>
    reconcileHsvWithExternalHex(hsvRef.current, effectiveHex),
  );
  const [hexText, setHexText] = useState<string>(effectiveHex);
  const [hexInvalid, setHexInvalid] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const svThumbRef = useRef<HTMLDivElement>(null);
  const hueThumbRef = useRef<HTMLDivElement>(null);
  const liveSwatchRef = useRef<HTMLSpanElement>(null);
  const hexInputRef = useRef<HTMLInputElement>(null);

  const activeDragRef = useRef<ActiveDrag | null>(null);
  const pendingPointRef = useRef<{ x: number; y: number } | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const previewActiveRef = useRef(false);
  const hexDirtyRef = useRef(false);
  const eyeDropperAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const onChangeRef = useRef(onChange);
  const onPreviewChangeRef = useRef(onPreviewChange);
  useLayoutEffect(() => {
    onChangeRef.current = onChange;
    onPreviewChangeRef.current = onPreviewChange;
  });

  const getDomNodes = useCallback(
    () => ({
      root: rootRef.current,
      svThumb: svThumbRef.current,
      hueThumb: hueThumbRef.current,
      liveSwatch: liveSwatchRef.current,
      hexInput: hexInputRef.current,
    }),
    [],
  );

  const applyIdleDomRefs = useCallback(
    (hsv: HsvColor, hex: string) => applyColorPickerIdleDom(getDomNodes(), hsv, hex),
    [getDomNodes],
  );

  const syncCommittedState = useCallback(
    (nextHsv: HsvColor, nextHex: string) => {
      applyIdleDomRefs(nextHsv, nextHex);
      setDisplayHsv(nextHsv);
      setHexText(nextHex);
      setHexInvalid(false);
      hexDirtyRef.current = false;
      onChangeRef.current(nextHex);
    },
    [applyIdleDomRefs],
  );

  const applyDragDomRefs = useCallback(
    (drag: ActiveDrag, hsv: HsvColor, hex: string) =>
      applyColorPickerDragDom(getDomNodes(), drag, hsv, hex),
    [getDomNodes],
  );

  useLayoutEffect(() => {
    if (activeDragRef.current !== null) return;
    const synced = reconcileHsvWithExternalHex(hsvRef.current, effectiveHex);
    hsvRef.current = synced;
    setDisplayHsv(synced);
    applyIdleDomRefs(synced, effectiveHex);
    if (
      hexInputRef.current !== document.activeElement
      || normalizeHexColor(hexInputRef.current?.value ?? "") !== effectiveHex
    ) {
      setHexText(effectiveHex);
      setHexInvalid(false);
      hexDirtyRef.current = false;
    }
  }, [applyIdleDomRefs, effectiveHex, hsvRef]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      pendingPointRef.current = null;
      activeDragRef.current = null;
      if (previewActiveRef.current) {
        previewActiveRef.current = false;
        onPreviewChangeRef.current?.(null);
      }
      if (eyeDropperAbortRef.current) {
        eyeDropperAbortRef.current.abort();
        eyeDropperAbortRef.current = null;
      }
      eyeDropperActiveRef.current = false;
    };
  }, [eyeDropperActiveRef]);

  const flushDragFrame = useCallback(() => {
    rafIdRef.current = null;
    const drag = activeDragRef.current;
    const point = pendingPointRef.current;
    if (!drag || !point) return;
    pendingPointRef.current = null;

    const nextHsv = computeHsvFromSurfacePoint(
      drag.kind,
      hsvRef.current,
      drag.rect,
      point.x,
      point.y,
    );
    hsvRef.current = nextHsv;
    const nextHex = hsvToHex(nextHsv.h, nextHsv.s, nextHsv.v);
    applyDragDomRefs(drag, nextHsv, nextHex);
    onPreviewChangeRef.current?.(nextHex);
  }, [applyDragDomRefs, hsvRef]);

  const startSurfaceDrag = useCallback(
    (kind: "sv" | "hue", event: PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || activeDragRef.current !== null) return;
      const surface = event.currentTarget;
      const rect = surface.getBoundingClientRect();
      const thumb = kind === "sv" ? svThumbRef.current : hueThumbRef.current;
      const thumbHalfW = thumb && thumb.offsetWidth > 0 ? thumb.offsetWidth / 2 : 8;
      const thumbHalfH = thumb && thumb.offsetHeight > 0 ? thumb.offsetHeight / 2 : 8;

      const drag: ActiveDrag = { kind, pointerId: event.pointerId, rect, thumbHalfW, thumbHalfH };
      activeDragRef.current = drag;
      pendingPointRef.current = null;

      event.preventDefault();
      surface.focus({ preventScroll: true });
      try {
        surface.setPointerCapture?.(event.pointerId);
      } catch {
        // Synthetic pointer events in test DOM environments may reject capture.
      }

      if (kind === "sv" && svThumbRef.current && rect.width > 0 && rect.height > 0) {
        svThumbRef.current.style.left = "0px";
        svThumbRef.current.style.top = "0px";
      }
      if (kind === "hue" && hueThumbRef.current && rect.width > 0) {
        hueThumbRef.current.style.left = "0px";
      }

      const nextHsv = computeHsvFromSurfacePoint(
        kind,
        hsvRef.current,
        rect,
        event.clientX,
        event.clientY,
      );
      hsvRef.current = nextHsv;
      const nextHex = hsvToHex(nextHsv.h, nextHsv.s, nextHsv.v);
      applyDragDomRefs(drag, nextHsv, nextHex);
      previewActiveRef.current = true;
      onPreviewChangeRef.current?.(nextHex);
    },
    [applyDragDomRefs, hsvRef],
  );

  const handleSurfacePointerMove = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const drag = activeDragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      pendingPointRef.current = { x: event.clientX, y: event.clientY };
      if (rafIdRef.current === null) {
        rafIdRef.current = requestAnimationFrame(flushDragFrame);
      }
    },
    [flushDragFrame],
  );

  const finishSurfaceDrag = useCallback(
    (event: PointerEvent<HTMLDivElement>) => {
      const drag = activeDragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;

      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }

      const pendingPoint = pendingPointRef.current;
      pendingPointRef.current = null;
      activeDragRef.current = null;
      if (pendingPoint) {
        hsvRef.current = computeHsvFromSurfacePoint(
          drag.kind,
          hsvRef.current,
          drag.rect,
          pendingPoint.x,
          pendingPoint.y,
        );
      }

      try {
        if (event.currentTarget.hasPointerCapture?.(drag.pointerId)) {
          event.currentTarget.releasePointerCapture(drag.pointerId);
        }
      } catch {
        // Ignore release errors for synthetic pointer events.
      }

      const finalHsv = { ...hsvRef.current };
      const finalHex = hsvToHex(finalHsv.h, finalHsv.s, finalHsv.v);
      syncCommittedState(finalHsv, finalHex);
      if (previewActiveRef.current) {
        previewActiveRef.current = false;
        onPreviewChangeRef.current?.(null);
      }
    },
    [hsvRef, syncCommittedState],
  );

  const commitHsv = useCallback(
    (nextHsv: HsvColor) => {
      hsvRef.current = nextHsv;
      syncCommittedState(nextHsv, hsvToHex(nextHsv.h, nextHsv.s, nextHsv.v));
    },
    [hsvRef, syncCommittedState],
  );

  const commitHex = useCallback(
    (nextHex: string) => {
      const nextHsv = reconcileHsvWithExternalHex(hsvRef.current, nextHex);
      hsvRef.current = nextHsv;
      syncCommittedState(nextHsv, nextHex);
    },
    [hsvRef, syncCommittedState],
  );

  const handleSvKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const next = stepSvHsv(hsvRef.current, event.key, event.shiftKey);
      if (!next) return;
      event.preventDefault();
      commitHsv(next);
    },
    [commitHsv, hsvRef],
  );

  const handleHueKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const next = stepHueHsv(hsvRef.current, event.key, event.shiftKey);
      if (!next) return;
      event.preventDefault();
      commitHsv(next);
    },
    [commitHsv, hsvRef],
  );

  const handleHexPaste = useCallback(
    (event: ClipboardEvent<HTMLInputElement>) => {
      const pasted = event.clipboardData?.getData("text") ?? "";
      const normalized = normalizeHexColor(pasted);
      if (!normalized) return;
      event.preventDefault();
      commitHex(normalized);
    },
    [commitHex],
  );

  const handleHexChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const raw = event.currentTarget.value;
      setHexText(raw);
      hexDirtyRef.current = true;

      if (FULL_HEX_RE.test(raw)) {
        const upper = raw.toUpperCase();
        const nextHsv = reconcileHsvWithExternalHex(hsvRef.current, upper);
        hsvRef.current = nextHsv;
        applyIdleDomRefs(nextHsv, upper);
        setDisplayHsv(nextHsv);
        setHexInvalid(false);
        hexDirtyRef.current = false;
        onChangeRef.current(upper);
        return;
      }

      setHexInvalid(normalizeHexColor(raw) === null);
    },
    [applyIdleDomRefs, hsvRef],
  );

  const handleHexKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      event.stopPropagation();
      const normalized = normalizeHexColor(hexText);
      if (normalized) commitHex(normalized);
      else setHexInvalid(true);
    },
    [commitHex, hexText],
  );

  const handleHexBlur = useCallback(() => {
    if (activeDragRef.current !== null) return;
    const normalized = normalizeHexColor(hexText);
    if (normalized) {
      if (hexDirtyRef.current) {
        commitHex(normalized);
      } else {
        setHexText(normalized);
        setHexInvalid(false);
      }
      return;
    }

    const fallbackCurrent = hsvToHex(hsvRef.current.h, hsvRef.current.s, hsvRef.current.v);
    setHexText(fallbackCurrent);
    setHexInvalid(false);
    hexDirtyRef.current = false;
  }, [commitHex, hexText, hsvRef]);

  const eyeDropperCtor = getEyeDropperConstructor();

  const handleEyeDropperClick = useCallback(async () => {
    const EyeDropperClass = getEyeDropperConstructor();
    if (!EyeDropperClass || eyeDropperAbortRef.current !== null) return;

    const controller = new AbortController();
    eyeDropperAbortRef.current = controller;
    eyeDropperActiveRef.current = true;
    try {
      const result = await new EyeDropperClass().open({ signal: controller.signal });
      if (!mountedRef.current) return;
      const normalized =
        typeof result?.sRGBHex === "string" ? normalizeHexColor(result.sRGBHex) : null;
      if (normalized) commitHex(normalized);
    } catch {
      // Ignore unsupported or canceled native EyeDropper rejections.
    } finally {
      if (eyeDropperAbortRef.current === controller) {
        eyeDropperAbortRef.current = null;
        eyeDropperActiveRef.current = false;
      }
    }
  }, [commitHex, eyeDropperActiveRef]);

  const displayHex = hsvToHex(displayHsv.h, displayHsv.s, displayHsv.v);
  const rootStyle = { "--cp-hue": String(displayHsv.h) } as CSSProperties;
  const eyedropperLabel = t("common.colorPicker.eyedropperLabel", { defaultValue: "Pick color from screen" });

  return (
    <div ref={rootRef} className="space-y-3" style={rootStyle}>
      <div
        tabIndex={0}
        role="slider"
        data-slot="color-picker-sv"
        aria-roledescription={t("common.colorPicker.svRoleDescription", { defaultValue: "2D color picker" })}
        aria-label={t("common.colorPicker.svLabel", { defaultValue: "Color saturation and brightness" })}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(displayHsv.s)}
        aria-valuetext={t("common.colorPicker.svValueText", {
          defaultValue: "Saturation {{saturation}}%, brightness {{brightness}}%, {{hex}}",
          saturation: Math.round(displayHsv.s),
          brightness: Math.round(displayHsv.v),
          hex: displayHex,
        })}
        className="relative h-[148px] w-full cursor-crosshair select-none touch-none rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover"
        onPointerDown={(event) => startSurfaceDrag("sv", event)}
        onPointerMove={handleSurfacePointerMove}
        onPointerUp={finishSurfaceDrag}
        onPointerCancel={finishSurfaceDrag}
        onLostPointerCapture={finishSurfaceDrag}
        onKeyDown={handleSvKeyDown}
      >
        <div
          aria-hidden="true"
          data-slot="color-picker-sv-fill"
          className="pointer-events-none absolute inset-0 overflow-hidden rounded-xl ring-1 ring-inset ring-foreground/10"
          style={{
            backgroundColor: "hsl(var(--cp-hue), 100%, 50%)",
            backgroundImage: SV_GRADIENT,
            forcedColorAdjust: "none",
          }}
        />
        <div
          ref={svThumbRef}
          aria-hidden="true"
          data-slot="color-picker-sv-thumb"
          className="pointer-events-none absolute size-4 rounded-full border-2 border-white bg-transparent shadow-[0_0_0_1px_rgba(0,0,0,0.6),inset_0_0_0_1px_rgba(0,0,0,0.35),0_2px_6px_rgba(0,0,0,0.35)] will-change-transform"
          style={{
            left: `${displayHsv.s}%`,
            top: `${100 - displayHsv.v}%`,
            transform: "translate3d(-50%, -50%, 0)",
            forcedColorAdjust: "none",
          }}
        />
      </div>

      <div
        tabIndex={0}
        role="slider"
        data-slot="color-picker-hue"
        aria-label={t("common.colorPicker.hueLabel", { defaultValue: "Hue" })}
        aria-valuemin={0}
        aria-valuemax={360}
        aria-valuenow={Math.round(displayHsv.h)}
        aria-valuetext={t("common.colorPicker.hueValueText", { defaultValue: "{{hue}}°", hue: Math.round(displayHsv.h) })}
        className="relative h-3.5 w-full cursor-ew-resize select-none touch-none rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover"
        onPointerDown={(event) => startSurfaceDrag("hue", event)}
        onPointerMove={handleSurfacePointerMove}
        onPointerUp={finishSurfaceDrag}
        onPointerCancel={finishSurfaceDrag}
        onLostPointerCapture={finishSurfaceDrag}
        onKeyDown={handleHueKeyDown}
      >
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden rounded-full ring-1 ring-inset ring-foreground/10"
          style={{ backgroundImage: HUE_GRADIENT, forcedColorAdjust: "none" }}
        />
        <div
          ref={hueThumbRef}
          aria-hidden="true"
          data-slot="color-picker-hue-thumb"
          className="pointer-events-none absolute top-1/2 size-4 rounded-full border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.6),0_2px_6px_rgba(0,0,0,0.35)] will-change-transform"
          style={{
            left: `${(displayHsv.h / 360) * 100}%`,
            transform: "translate3d(-50%, -50%, 0)",
            backgroundColor: "hsl(var(--cp-hue), 100%, 50%)",
            forcedColorAdjust: "none",
          }}
        />
      </div>

      {presets.length > 0 && (
        <div
          role="group"
          aria-label={t("common.colorPicker.presetsLabel", { defaultValue: "Color presets" })}
          className="grid grid-cols-8 justify-items-center gap-1.5"
        >
          {presets.map((preset) => {
            const normalizedPreset = normalizeHexColor(preset.hex);
            if (!normalizedPreset) return null;
            const isSelected = committedHex !== null && normalizedPreset === committedHex;
            const presetAriaLabel = `${preset.label} (${normalizedPreset})`;
            return (
              <Button
                key={`${preset.label}-${normalizedPreset}`}
                type="button"
                variant="ghost"
                size="inline"
                data-slot="color-picker-preset"
                aria-label={presetAriaLabel}
                aria-pressed={isSelected}
                title={presetAriaLabel}
                className={cn(
                  "relative size-6 shrink-0 rounded-full p-0 hover:bg-transparent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-popover",
                  isSelected
                    ? "ring-2 ring-ring ring-offset-2 ring-offset-popover"
                    : "hover:ring-2 hover:ring-foreground/35 hover:ring-offset-1 hover:ring-offset-popover",
                )}
                onClick={() => commitHex(normalizedPreset)}
              >
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 rounded-full ring-1 ring-inset ring-foreground/15"
                  style={{ backgroundColor: normalizedPreset, forcedColorAdjust: "none" }}
                />
                {isSelected && (
                  <Check
                    aria-hidden="true"
                    className="relative z-10 size-3.5 stroke-[2.75]"
                    style={{ color: contrastInkForHex(normalizedPreset) }}
                  />
                )}
              </Button>
            );
          })}
        </div>
      )}

      <div className="flex items-center gap-2">
        <div
          aria-hidden="true"
          data-slot="color-picker-swatch"
          className="h-9 w-9 shrink-0 overflow-hidden rounded-md border border-input p-1"
        >
          <span
            ref={liveSwatchRef}
            className="block size-full rounded-[4px] ring-1 ring-inset ring-foreground/10"
            style={{ backgroundColor: displayHex, forcedColorAdjust: "none" }}
          />
        </div>

        <Input
          ref={hexInputRef}
          type="text"
          spellCheck={false}
          autoComplete="off"
          maxLength={7}
          data-slot="color-picker-hex"
          aria-label={t("common.colorPicker.hexLabel", { defaultValue: "Hex color" })}
          aria-invalid={hexInvalid}
          value={hexText}
          className="h-9 flex-1 font-mono text-xs uppercase"
          onPaste={handleHexPaste}
          onChange={handleHexChange}
          onKeyDown={handleHexKeyDown}
          onBlur={handleHexBlur}
        />

        {eyeDropperCtor !== null && (
          <Button
            type="button"
            variant="outline"
            size="icon"
            data-slot="color-picker-eyedropper"
            aria-label={eyedropperLabel}
            title={eyedropperLabel}
            className="h-9 w-9 shrink-0"
            onClick={() => void handleEyeDropperClick()}
          >
            <Pipette aria-hidden="true" className="size-4" />
          </Button>
        )}
      </div>

      {footerNote != null && footerNote !== false && (
        <div
          data-slot="color-picker-footer-note"
          className="text-[11px] leading-snug text-muted-foreground"
        >
          {footerNote}
        </div>
      )}
    </div>
  );
}

export function ColorPickerPopover({
  value,
  fallbackColor = DEFAULT_FALLBACK_COLOR,
  onChange,
  onPreviewChange,
  open: openProp,
  onOpenChange,
  disabled = false,
  ariaLabel,
  trigger,
  presets = DEFAULT_COLOR_PRESETS,
  footerNote,
  side = "right",
  align = "center",
  sideOffset = 8,
  collisionPadding = 12,
  modal = true,
  contentClassName,
  triggerClassName,
}: ColorPickerPopoverProps) {
  const { t } = useTranslation();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);

  const isControlled = openProp !== undefined;
  const rawOpen = isControlled ? openProp : uncontrolledOpen;
  const isOpen = disabled ? false : rawOpen;

  const committedHex = value ? normalizeHexColor(value) : null;
  const normalizedFallback = normalizeHexColor(fallbackColor) ?? DEFAULT_FALLBACK_COLOR;
  const effectiveHex = committedHex ?? normalizedFallback;

  const hsvRef = useRef<HsvColor>(hexToHsv(effectiveHex));
  const eyeDropperActiveRef = useRef(false);
  const onOpenChangeRef = useRef(onOpenChange);
  useLayoutEffect(() => { onOpenChangeRef.current = onOpenChange; });

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (disabled && nextOpen) return;
      if (!isControlled) setUncontrolledOpen(nextOpen);
      onOpenChangeRef.current?.(nextOpen);
    },
    [disabled, isControlled],
  );

  useEffect(() => {
    if (disabled && !isControlled && uncontrolledOpen) {
      setUncontrolledOpen(false);
      onOpenChangeRef.current?.(false);
    }
  }, [disabled, isControlled, uncontrolledOpen]);

  const defaultTriggerLabel =
    ariaLabel ?? t("common.colorPicker.triggerLabel", { defaultValue: "Choose color" });
  const customTriggerDisabled = disabled ? true : undefined;

  const triggerNode = trigger ? (
    <PopoverTrigger asChild disabled={customTriggerDisabled}>
      {trigger}
    </PopoverTrigger>
  ) : (
    <PopoverTrigger asChild data-slot="color-picker-trigger">
      <ColorSwatchTrigger
        color={committedHex}
        disabled={disabled}
        aria-label={defaultTriggerLabel}
        className={triggerClassName}
      />
    </PopoverTrigger>
  );

  return (
    <Popover modal={modal} open={isOpen} onOpenChange={handleOpenChange}>
      {triggerNode}
      <PopoverContent
        data-slot="color-picker-popover"
        side={side}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        sticky="always"
        className={cn(
          "z-[60] w-[264px] rounded-2xl border border-border bg-popover p-3 text-popover-foreground shadow-2xl",
          contentClassName,
        )}
        onEscapeKeyDown={(event) => event.stopPropagation()}
        onPointerDownOutside={(event) => { if (eyeDropperActiveRef.current) event.preventDefault(); }}
        onInteractOutside={(event) => { if (eyeDropperActiveRef.current) event.preventDefault(); }}
        onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
      >
        <ColorPickerBody
          committedHex={committedHex}
          effectiveHex={effectiveHex}
          hsvRef={hsvRef}
          eyeDropperActiveRef={eyeDropperActiveRef}
          presets={presets}
          footerNote={footerNote}
          onChange={onChange}
          onPreviewChange={onPreviewChange}
        />
      </PopoverContent>
    </Popover>
  );
}
