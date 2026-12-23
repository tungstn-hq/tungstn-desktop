import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { animateSettingsScroll, isSettingsScrollAnimating } from "@/shared/settings-shell";
import type {
  SettingsSectionId,
  SettingsSubheadingDefinition,
} from "@/features/settings/model/settings-navigation";
import { SETTINGS_SUBHEADING_SCROLL_PADDING } from "./use-settings-scroll-padding";

interface Subheading extends SettingsSubheadingDefinition {
  element: HTMLElement;
}

interface SubheadingNavigation {
  sectionId: SettingsSectionId;
  subheadings: SettingsSubheadingDefinition[];
  activeSubheadingId: string | null;
}

// Advance once the current heading has slipped slightly behind the sticky header.
const HEADING_EXIT_OFFSET = 8;

export function useSettingsSubheadings(
  scrollAreaRef: RefObject<HTMLDivElement | null>,
  activeSection: SettingsSectionId,
) {
  const headingsRef = useRef<Subheading[]>([]);
  const scrollTargetRef = useRef<{ id: string; top: number; reached: boolean } | null>(null);
  const updateNavigationRef = useRef<(() => void) | null>(null);
  const [navigation, setNavigation] = useState<SubheadingNavigation>({
    sectionId: activeSection,
    subheadings: [],
    activeSubheadingId: null,
  });

  useLayoutEffect(() => {
    const scroller = scrollAreaRef.current;
    const section = scroller?.querySelector<HTMLElement>(
      `[data-settings-section-id="${activeSection}"]`,
    );
    if (!scroller || !section) return;

    const header = section.querySelector<HTMLElement>("[data-settings-section-header]");
    let animationFrame: number | null = null;

    const updateNavigation = () => {
      const visibleTop = scroller.getBoundingClientRect().top
        + (header?.getBoundingClientRect().height ?? 0);
      const headings = headingsRef.current;
      let current = headings.find(
        ({ element }) => element.getBoundingClientRect().top >= visibleTop - HEADING_EXIT_OFFSET,
      ) ?? headings.at(-1);
      const target = scrollTargetRef.current;
      if (target && (isSettingsScrollAnimating(scroller) || Math.abs(scroller.scrollTop - target.top) <= 1)) {
        // Short sections and headings in the same row can share a scroll destination.
        if (Math.abs(scroller.scrollTop - target.top) <= 1) {
          target.reached = true;
        }
        current = headings.find(({ id }) => id === target.id) ?? current;
      } else if (target?.reached) {
        scrollTargetRef.current = null;
      }
      const activeSubheadingId = current?.id ?? null;

      setNavigation((previous) => {
        if (
          previous.sectionId === activeSection
          && previous.activeSubheadingId === activeSubheadingId
          && previous.subheadings.length === headings.length
          && previous.subheadings.every((heading, index) => (
            heading.id === headings[index]?.id && heading.label === headings[index]?.label
          ))
        ) return previous;

        return {
          sectionId: activeSection,
          subheadings: headings.map(({ id, label }) => ({ id, label })),
          activeSubheadingId,
        };
      });
    };

    const collectHeadings = () => {
      headingsRef.current = Array.from(
        section.querySelectorAll<HTMLElement>("[data-settings-subheading]"),
      ).flatMap((element, index) => {
        const label = element.textContent?.trim();
        if (!label) return [];
        const id = element.closest<HTMLElement>("[data-setting-id]")?.dataset.settingId
          ?? `${activeSection}-heading-${index}`;
        return [{ id, label, element }];
      });
      updateNavigation();
    };

    const scheduleUpdate = () => {
      if (animationFrame === null) {
        animationFrame = window.requestAnimationFrame(() => {
          animationFrame = null;
          updateNavigation();
        });
      }
    };

    updateNavigationRef.current = updateNavigation;
    collectHeadings();
    const mutationObserver = new MutationObserver(collectHeadings);
    mutationObserver.observe(section, { childList: true, characterData: true, subtree: true });
    const resizeObserver = new ResizeObserver(scheduleUpdate);
    resizeObserver.observe(scroller);
    if (scroller.firstElementChild) resizeObserver.observe(scroller.firstElementChild);
    scroller.addEventListener("scroll", scheduleUpdate, { passive: true });

    return () => {
      mutationObserver.disconnect();
      resizeObserver.disconnect();
      scroller.removeEventListener("scroll", scheduleUpdate);
      if (animationFrame !== null) window.cancelAnimationFrame(animationFrame);
      headingsRef.current = [];
      scrollTargetRef.current = null;
      updateNavigationRef.current = null;
    };
  }, [activeSection, scrollAreaRef]);

  const scrollToSubheading = useCallback((id: string) => {
    const scroller = scrollAreaRef.current;
    const heading = headingsRef.current.find((entry) => entry.id === id)?.element;
    if (!scroller || !heading) return;

    const computeTargetTop = () => {
      if (!scroller.contains(heading)) return scroller.scrollTop;
      const header = heading.closest("[data-settings-section-id]")
        ?.querySelector<HTMLElement>("[data-settings-section-header]");
      const top = scroller.scrollTop + heading.getBoundingClientRect().top
        - scroller.getBoundingClientRect().top
        - (header?.getBoundingClientRect().height ?? 0) - SETTINGS_SUBHEADING_SCROLL_PADDING;
      return Math.max(0, Math.min(top, scroller.scrollHeight - scroller.clientHeight));
    };

    const targetTop = computeTargetTop();
    scrollTargetRef.current = { id, top: targetTop, reached: false };
    animateSettingsScroll(scroller, computeTargetTop, {
      behavior: "smooth",
      onComplete: () => {
        if (scrollTargetRef.current?.id === id) {
          scrollTargetRef.current.top = computeTargetTop();
        }
        updateNavigationRef.current?.();
      },
    });
    updateNavigationRef.current?.();
  }, [scrollAreaRef]);

  return {
    subheadings: navigation.sectionId === activeSection ? navigation.subheadings : [],
    activeSubheadingId: navigation.sectionId === activeSection ? navigation.activeSubheadingId : null,
    scrollToSubheading,
  };
}
