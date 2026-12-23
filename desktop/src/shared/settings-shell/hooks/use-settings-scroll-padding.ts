import { useLayoutEffect, useState, type RefObject } from "react";

export const SETTINGS_SUBHEADING_SCROLL_PADDING = 16;

export interface UseSettingsScrollPaddingOptions {
  alignTarget?: "subheading" | "section";
}

export function useSettingsScrollPadding(
  scrollAreaRef: RefObject<HTMLDivElement | null>,
  contentRef: RefObject<HTMLDivElement | null>,
  resetKey: string | number,
  options?: UseSettingsScrollPaddingOptions,
) {
  const alignTarget = options?.alignTarget ?? "subheading";
  const [padding, setPadding] = useState(0);

  useLayoutEffect(() => {
    const scroller = scrollAreaRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return;
    let animationFrame: number | null = null;

    const updatePadding = () => {
      const footerPadding = content.parentElement
        ? Number.parseFloat(getComputedStyle(content.parentElement).paddingBottom) || 0
        : 0;

      if (alignTarget === "section") {
        const lastSection = Array.from(
          content.querySelectorAll<HTMLElement>("[data-settings-section-id]"),
        ).at(-1);
        if (!lastSection) {
          setPadding(0);
          return;
        }

        const contentBelowSection = content.getBoundingClientRect().bottom
          - lastSection.getBoundingClientRect().top + footerPadding;

        setPadding(Math.max(0, Math.ceil(scroller.clientHeight - contentBelowSection)));
        return;
      }

      const lastHeading = Array.from(
        content.querySelectorAll<HTMLElement>("[data-settings-subheading]"),
      ).at(-1);
      if (!lastHeading) {
        setPadding(0);
        return;
      }

      const header = lastHeading.closest("[data-settings-section-id]")
        ?.querySelector<HTMLElement>("[data-settings-section-header]");
      const contentBelowHeading = content.getBoundingClientRect().bottom
        - lastHeading.getBoundingClientRect().top + footerPadding;

      // Give the last heading the same landing position as every earlier heading.
      setPadding(Math.max(0, Math.ceil(
        scroller.clientHeight - (header?.getBoundingClientRect().height ?? 0)
          - SETTINGS_SUBHEADING_SCROLL_PADDING - contentBelowHeading,
      )));
    };

    const scheduleUpdate = () => {
      if (animationFrame !== null) return;
      animationFrame = window.requestAnimationFrame(() => {
        animationFrame = null;
        updatePadding();
      });
    };

    updatePadding();
    const resizeObserver = new ResizeObserver(scheduleUpdate);
    resizeObserver.observe(scroller);
    resizeObserver.observe(content);
    const mutationObserver = new MutationObserver(scheduleUpdate);
    mutationObserver.observe(content, { childList: true, subtree: true });

    return () => {
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      if (animationFrame !== null) window.cancelAnimationFrame(animationFrame);
    };
  }, [alignTarget, contentRef, resetKey, scrollAreaRef]);

  return padding;
}
