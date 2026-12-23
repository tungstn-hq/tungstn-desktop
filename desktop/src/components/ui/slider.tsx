"use client"

import * as React from "react"
import { Slider as SliderPrimitive } from "radix-ui"

import { cn } from "@/lib/utils"

type SliderProps = React.ComponentProps<typeof SliderPrimitive.Root> & {
  size?: "default" | "lg"
  rangeClassName?: string
  thumbClassName?: string
  trackClassName?: string
}

const sliderSizes = {
  default: {
    root: "h-5",
    track: "h-1",
    verticalRoot: "w-5",
    verticalTrack: "w-1",
    thumb: "size-2",
  },
  lg: {
    root: "h-6",
    track: "h-1.5",
    verticalRoot: "w-6",
    verticalTrack: "w-1.5",
    thumb: "size-3",
  },
}

function Slider({
  "aria-label": ariaLabel,
  "aria-labelledby": ariaLabelledBy,
  "aria-describedby": ariaDescribedBy,
  className,
  defaultValue,
  orientation,
  rangeClassName,
  size = "default",
  thumbClassName,
  trackClassName,
  value,
  min = 0,
  max = 100,
  ...props
}: SliderProps) {
  const isVertical = orientation === "vertical";
  const sizeClasses = sliderSizes[size];
  const _values = React.useMemo(
    () =>
      Array.isArray(value)
        ? value
        : Array.isArray(defaultValue)
          ? defaultValue
          : [min, max],
    [value, defaultValue, min, max]
  )

  return (
    <SliderPrimitive.Root
      data-slot="slider"
      data-size={size}
      defaultValue={defaultValue}
      value={value}
      min={min}
      max={max}
      orientation={orientation}
      className={cn(
        "group/slider relative flex touch-none items-center select-none data-disabled:opacity-50",
        isVertical ? "h-full flex-col" : "w-full",
        isVertical ? sizeClasses.verticalRoot : sizeClasses.root,
        className
      )}
      {...props}
    >
      <SliderPrimitive.Track
        data-slot="slider-track"
        className={cn(
          "relative grow overflow-hidden rounded-full bg-primary/25",
          isVertical ? "h-full" : "w-full",
          isVertical ? sizeClasses.verticalTrack : sizeClasses.track,
          trackClassName,
        )}
      >
        <SliderPrimitive.Range
          data-slot="slider-range"
          className={cn(
            "absolute bg-primary/75 select-none",
            isVertical ? "w-full" : "h-full",
            rangeClassName,
          )}
        />
      </SliderPrimitive.Track>
      {Array.from({ length: _values.length }, (_, index) => (
        <SliderPrimitive.Thumb
          data-slot="slider-thumb"
          key={index}
          aria-label={ariaLabel}
          aria-labelledby={ariaLabelledBy}
          aria-describedby={ariaDescribedBy}
          className={cn(
            "relative block shrink-0 rounded-full border-0 bg-primary/90 opacity-0 shadow-sm transition-none select-none after:absolute after:-inset-2 group-hover/slider:opacity-100 group-active/slider:opacity-100 focus-visible:opacity-100 focus-visible:outline-hidden disabled:pointer-events-none",
            sizeClasses.thumb,
            thumbClassName,
          )}
        />
      ))}
    </SliderPrimitive.Root>
  )
}

export { Slider }
