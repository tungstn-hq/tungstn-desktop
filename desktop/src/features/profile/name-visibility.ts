import { useEffect, useRef, useState } from "react";

interface Registration { visible: boolean; eligible: boolean; animated: boolean; preview: boolean; update: (visible: boolean, animated: boolean) => void }
const labels = new Map<Element, Registration>();
let observer: IntersectionObserver | undefined;

function allocate() {
  let slots = 24;
  // Visible authoring previews take priority over the timeline underneath a
  // settings overlay, while still sharing the same bounded animation budget.
  for (const label of [...labels.values()].sort((a, b) => Number(b.preview) - Number(a.preview))) {
    label.animated = label.visible && label.eligible && slots > 0;
    if (label.animated) slots--;
    label.update(label.visible, label.animated);
  }
}

export function observeUsername(element: Element, eligible: boolean, update: Registration["update"], preview = false) {
  if (!observer && typeof IntersectionObserver !== "undefined") observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const label = labels.get(entry.target);
      if (label) label.visible = entry.isIntersecting && entry.intersectionRatio > 0;
    }
    allocate();
  });
  labels.set(element, { visible: false, eligible, animated: false, preview, update });
  observer?.observe(element);
  return {
    eligible(value: boolean) { const label = labels.get(element); if (label) label.eligible = value; allocate(); },
    remove() { observer?.unobserve(element); labels.delete(element); allocate(); if (!labels.size) { observer?.disconnect(); observer = undefined; } },
  };
}

export function useNameVisibility(eligible: boolean, preview = false) {
  const ref = useRef<HTMLSpanElement>(null);
  const registration = useRef<ReturnType<typeof observeUsername> | null>(null);
  const [state, setState] = useState({ visible: false, animated: false });
  useEffect(() => {
    if (!ref.current) return;
    const current = observeUsername(ref.current, eligible, (visible, animated) => setState((old) => old.visible === visible && old.animated === animated ? old : { visible, animated }), preview);
    registration.current = current;
    return () => { current.remove(); registration.current = null; };
  }, [preview]);
  useEffect(() => { registration.current?.eligible(eligible); }, [eligible]);
  return { ref, ...state };
}
