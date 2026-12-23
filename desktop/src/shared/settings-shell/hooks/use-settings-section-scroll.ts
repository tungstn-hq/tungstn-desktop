import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import {
  animateSettingsScroll,
  cancelSettingsScroll,
  isSettingsScrollAnimating,
} from "../lib/settings-smooth-scroll";

const SCROLL_SETTLE_MS = 120;
const SECTION_SNAP_DISTANCE = 96;
const POSITION_TOLERANCE = 1;
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " ", "Tab"]);

interface SectionTarget<TSectionId extends string> {
  sectionId: TSectionId;
  element: HTMLElement;
  behavior: ScrollBehavior;
  settled: boolean;
}

interface SectionScrollController<TSectionId extends string> {
  scrollTo: (sectionId: TSectionId, element: HTMLElement, behavior: ScrollBehavior) => void;
  release: () => void;
}

function elementTop(scroller: HTMLElement, element: HTMLElement) {
  return scroller.scrollTop + element.getBoundingClientRect().top
    - scroller.getBoundingClientRect().top;
}

export function useSettingsSectionScroll<TSectionId extends string>(
  scrollAreaRef: RefObject<HTMLDivElement | null>,
  onSectionChange: (sectionId: TSectionId) => void,
) {
  const controllerRef = useRef<SectionScrollController<TSectionId> | null>(null);

  useLayoutEffect(() => {
    const scroller = scrollAreaRef.current;
    if (!scroller) return;
    let target: SectionTarget<TSectionId> | null = null;
    let settleTimeout: number | null = null;
    let resizeFrame: number | null = null;
    let lastSettledTop = scroller.scrollTop;
    let scrolling = false;
    let pointerDown = false;
    let skipSnap = false;

    const clearSettleTimeout = () => {
      if (settleTimeout !== null) window.clearTimeout(settleTimeout);
      settleTimeout = null;
    };

    const targetTop = (element: HTMLElement) => Math.max(0, Math.min(
      elementTop(scroller, element), scroller.scrollHeight - scroller.clientHeight,
    ));

    const finishTargetScroll = (element: HTMLElement) => {
      if (!target || target.element !== element) return;
      if (!scroller.contains(element)) {
        target = null;
        return;
      }
      target.settled = true;
      lastSettledTop = scroller.scrollTop;
      onSectionChange(target.sectionId);
    };

    const startTargetScroll = (element: HTMLElement, behavior: ScrollBehavior) => {
      clearSettleTimeout();
      animateSettingsScroll(
        scroller,
        () => (scroller.contains(element) ? targetTop(element) : scroller.scrollTop),
        {
          behavior,
          onComplete: () => finishTargetScroll(element),
        },
      );
    };

    const alignTarget = () => {
      if (!target || !scroller.contains(target.element)) {
        target = null;
        return false;
      }
      const top = targetTop(target.element);
      target.settled = true;
      // Keep the heading aligned if settings finish loading or resize after arrival.
      if (Math.abs(scroller.scrollTop - top) > POSITION_TOLERANCE) {
        scroller.scrollTo({ top, behavior: "instant" });
      }
      lastSettledTop = scroller.scrollTop;
      onSectionChange(target.sectionId);
      return true;
    };

    const settle = () => {
      if (isSettingsScrollAnimating(scroller)) return;
      clearSettleTimeout();
      if (pointerDown) return;
      scrolling = false;
      if (alignTarget()) return;

      const sections = Array.from(
        scroller.querySelectorAll<HTMLElement>("[data-settings-section-id]"),
      ).map((element) => ({ element, top: elementTop(scroller, element) }));
      const maxTop = scroller.scrollHeight - scroller.clientHeight;
      const nearest = sections.reduce<typeof sections[number] | undefined>((best, section) => (
        !best || Math.abs(section.top - scroller.scrollTop) < Math.abs(best.top - scroller.scrollTop)
          ? section : best
      ), undefined);

      // Only help a downward scroll reach a heading still ahead. Never undo an overshoot.
      if (!skipSnap && nearest && nearest.top <= maxTop + POSITION_TOLERANCE
        && scroller.scrollTop > lastSettledTop
        && nearest.top - scroller.scrollTop > POSITION_TOLERANCE
        && nearest.top - scroller.scrollTop <= SECTION_SNAP_DISTANCE
        && nearest.top - lastSettledTop > SECTION_SNAP_DISTANCE) {
        const sectionId = nearest.element.dataset.settingsSectionId as TSectionId;
        target = { sectionId, element: nearest.element, behavior: "smooth", settled: false };
        onSectionChange(sectionId);
        startTargetScroll(nearest.element, "smooth");
        return;
      }

      skipSnap = false;
      lastSettledTop = scroller.scrollTop;
      const current = maxTop > 0 && scroller.scrollTop >= maxTop - POSITION_TOLERANCE
        ? sections.at(-1)
        : sections.findLast(({ top }) => top <= scroller.scrollTop + POSITION_TOLERANCE) ?? sections[0];
      if (current) onSectionChange(current.element.dataset.settingsSectionId as TSectionId);
    };

    const scheduleSettle = () => {
      clearSettleTimeout();
      settleTimeout = window.setTimeout(settle, SCROLL_SETTLE_MS);
    };

    const handleScroll = () => {
      if (isSettingsScrollAnimating(scroller)) return;
      scrolling = true;
      scheduleSettle();
    };

    const releaseForInput = () => {
      cancelSettingsScroll(scroller);
      if (!scrolling) lastSettledTop = scroller.scrollTop;
      target = null;
      skipSnap = false;
    };
    const handleWheel = (event: WheelEvent) => {
      if (event.deltaY !== 0) releaseForInput();
    };
    const handleKey = (event: KeyboardEvent) => {
      if (!event.defaultPrevented && SCROLL_KEYS.has(event.key)) releaseForInput();
    };
    const handlePointerDown = () => {
      pointerDown = true;
      releaseForInput();
    };
    const handlePointerUp = () => {
      pointerDown = false;
      if (scrolling) scheduleSettle();
    };
    const handleResize = () => {
      if (resizeFrame !== null) return;
      resizeFrame = window.requestAnimationFrame(() => {
        resizeFrame = null;
        if (target?.settled) alignTarget();
      });
    };

    controllerRef.current = {
      scrollTo: (sectionId, element, behavior) => {
        target = { sectionId, element, behavior, settled: false };
        skipSnap = false;
        startTargetScroll(element, behavior);
      },
      release: () => {
        // Subheading navigation has its own offset and must not snap to the main heading.
        cancelSettingsScroll(scroller);
        target = null;
        skipSnap = true;
        clearSettleTimeout();
      },
    };

    const resizeObserver = new ResizeObserver(handleResize);
    resizeObserver.observe(scroller);
    if (scroller.firstElementChild) resizeObserver.observe(scroller.firstElementChild);
    scroller.addEventListener("scroll", handleScroll, { passive: true });
    scroller.addEventListener("scrollend", settle);
    scroller.addEventListener("wheel", handleWheel, { passive: true });
    scroller.addEventListener("keydown", handleKey);
    scroller.addEventListener("pointerdown", handlePointerDown, { passive: true });
    window.addEventListener("pointerup", handlePointerUp, true);
    window.addEventListener("pointercancel", handlePointerUp, true);

    return () => {
      controllerRef.current = null;
      cancelSettingsScroll(scroller);
      clearSettleTimeout();
      if (resizeFrame !== null) window.cancelAnimationFrame(resizeFrame);
      resizeObserver.disconnect();
      scroller.removeEventListener("scroll", handleScroll);
      scroller.removeEventListener("scrollend", settle);
      scroller.removeEventListener("wheel", handleWheel);
      scroller.removeEventListener("keydown", handleKey);
      scroller.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("pointerup", handlePointerUp, true);
      window.removeEventListener("pointercancel", handlePointerUp, true);
    };
  }, [onSectionChange, scrollAreaRef]);

  const scrollToSectionTarget = useCallback((
    sectionId: TSectionId, element: HTMLElement, behavior: ScrollBehavior,
  ) => controllerRef.current?.scrollTo(sectionId, element, behavior), []);
  const releaseSectionTarget = useCallback(() => controllerRef.current?.release(), []);
  return { scrollToSectionTarget, releaseSectionTarget };
}
