const MIN_SCROLL_DURATION_MS = 150;
const MAX_SCROLL_DURATION_MS = 340;
const MAX_FRAME_DELTA_MS = 50;
const POSITION_TOLERANCE = 1;
const INTERRUPT_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Tab"]);

interface ActiveScrollAnimation {
  frameId: number;
  cleanup: () => void;
}

const activeAnimations = new WeakMap<HTMLElement, ActiveScrollAnimation>();

export function prefersReducedMotion(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function computeSettingsScrollDurationMs(distance: number): number {
  if (distance <= POSITION_TOLERANCE) return 0;
  return Math.round(
    Math.min(
      MAX_SCROLL_DURATION_MS,
      Math.max(MIN_SCROLL_DURATION_MS, 115 + Math.sqrt(distance) * 3),
    ),
  );
}

function easeInOutQuad(progress: number): number {
  return progress < 0.5
    ? 2 * progress * progress
    : 1 - ((-2 * progress + 2) ** 2) / 2;
}

export function isSettingsScrollAnimating(scroller: HTMLElement): boolean {
  return activeAnimations.has(scroller);
}

export function cancelSettingsScroll(scroller: HTMLElement): void {
  const active = activeAnimations.get(scroller);
  if (!active) return;
  activeAnimations.delete(scroller);
  window.cancelAnimationFrame(active.frameId);
  active.cleanup();
}

export interface AnimateSettingsScrollOptions {
  behavior: ScrollBehavior;
  onComplete?: () => void;
}

export function animateSettingsScroll(
  scroller: HTMLElement,
  getTargetTop: () => number,
  { behavior, onComplete }: AnimateSettingsScrollOptions,
): void {
  cancelSettingsScroll(scroller);

  const startTop = scroller.scrollTop;
  const initialTarget = getTargetTop();
  const distance = Math.abs(initialTarget - startTop);

  if (behavior !== "smooth" || prefersReducedMotion() || distance <= POSITION_TOLERANCE) {
    scroller.scrollTo({ top: initialTarget, behavior: "instant" });
    onComplete?.();
    return;
  }

  const duration = computeSettingsScrollDurationMs(distance);
  let lastFrameTime: number | null = null;
  let elapsed = 0;

  const handleWheel = (event: WheelEvent) => {
    if (event.deltaY !== 0) cancelSettingsScroll(scroller);
  };
  const handlePointerOrTouch = () => {
    cancelSettingsScroll(scroller);
  };
  const handleKeyDown = (event: KeyboardEvent) => {
    if (!event.defaultPrevented && INTERRUPT_KEYS.has(event.key)) {
      cancelSettingsScroll(scroller);
    }
  };

  const cleanup = () => {
    scroller.removeEventListener("wheel", handleWheel);
    scroller.removeEventListener("pointerdown", handlePointerOrTouch);
    scroller.removeEventListener("touchstart", handlePointerOrTouch);
    scroller.removeEventListener("keydown", handleKeyDown);
  };

  const entry: ActiveScrollAnimation = {
    frameId: 0,
    cleanup,
  };

  scroller.addEventListener("wheel", handleWheel, { passive: true });
  scroller.addEventListener("pointerdown", handlePointerOrTouch, { passive: true });
  scroller.addEventListener("touchstart", handlePointerOrTouch, { passive: true });
  scroller.addEventListener("keydown", handleKeyDown);
  activeAnimations.set(scroller, entry);

  const step = () => {
    if (activeAnimations.get(scroller) !== entry) return;

    const now = performance.now();
    // Anchor the clock to the first painted frame after React commit/layout so
    // heavy re-renders cannot consume the animation budget before motion starts.
    if (lastFrameTime === null) {
      lastFrameTime = now;
      entry.frameId = window.requestAnimationFrame(step);
      return;
    }

    const delta = Math.min(MAX_FRAME_DELTA_MS, Math.max(0, now - lastFrameTime));
    lastFrameTime = now;
    elapsed += delta;

    const progress = duration > 0 ? Math.min(1, elapsed / duration) : 1;
    const targetTop = getTargetTop();

    if (progress >= 1) {
      // Keep activeAnimations populated during the final scrollTo so synchronous
      // scroll/scrollend handlers do not double-trigger settle before onComplete.
      scroller.scrollTo({ top: targetTop, behavior: "instant" });
      if (activeAnimations.get(scroller) !== entry) return;
      activeAnimations.delete(scroller);
      cleanup();
      onComplete?.();
      return;
    }

    const nextTop = startTop + (targetTop - startTop) * easeInOutQuad(progress);
    scroller.scrollTo({ top: nextTop, behavior: "instant" });
    if (activeAnimations.get(scroller) !== entry) return;
    entry.frameId = window.requestAnimationFrame(step);
  };

  entry.frameId = window.requestAnimationFrame(step);
}
