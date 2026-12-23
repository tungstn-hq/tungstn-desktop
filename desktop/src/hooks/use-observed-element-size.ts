import { useLayoutEffect, useRef, useState, type RefObject } from "react";

export interface ObservedElementSize {
  width: number;
  height: number;
}

const EMPTY_SIZE: ObservedElementSize = { width: 0, height: 0 };

export function useObservedElementSize<T extends HTMLElement>(): {
  ref: RefObject<T | null>;
  size: ObservedElementSize;
} {
  const ref = useRef<T | null>(null);
  const [size, setSize] = useState<ObservedElementSize>(EMPTY_SIZE);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;

    const measure = () => {
      const rect = element.getBoundingClientRect();
      const next = {
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      };
      setSize((current) => (
        current.width === next.width && current.height === next.height ? current : next
      ));
    };

    measure();
    if (typeof ResizeObserver !== "function") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }

    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return { ref, size };
}
