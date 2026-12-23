import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  cancelSettingsScroll,
  SettingsContentContainer,
  SettingsStickyHeader,
} from "@/shared/settings-shell";
import { GlobalSettingsLayout } from "@/features/settings/components/global-settings-layout";
import { SecuritySettings } from "@/features/settings/components/security-settings";
import {
  DEFAULT_SETTINGS_CATEGORY,
  DEFAULT_SETTINGS_SECTION,
  getSettingsCategories,
  type SettingsCategoryId,
  type SettingsSectionId,
} from "@/features/settings/model/settings-navigation";
import {
  translateSettingsCategoryLabel,
  translateSettingsSectionLabel,
} from "@/features/settings/model/settings-i18n";
import { usePreference, preferenceKeys } from "@/hooks/use-preference";
import { AccountDeveloperSettingsSection } from "@/features/settings/sections/account-developer-settings";
import { AccountEmoticonsSettingsSection } from "@/features/settings/sections/account-emoticons-settings";
import { AccountSoundboardSettingsSection } from "@/features/settings/sections/account-soundboard-settings";
import { AccountProfileSettingsSection } from "@/features/settings/sections/account-profile-settings";
import { AboutSettingsSection } from "@/features/settings/sections/about-settings";
import { AccountPrivacySettingsSection } from "@/features/settings/sections/account-privacy-settings";
import { AccountSettingsSection } from "@/features/settings/sections/account-settings";
import { AppearanceSettingsSection } from "@/features/settings/sections/appearance-settings";
import { GeneralSettingsSection } from "@/features/settings/sections/general-settings";
import { KeyboardShortcutsSettingsSection } from "@/features/settings/sections/keyboard-shortcuts-settings";
import { NotificationsSettingsSection } from "@/features/settings/sections/notifications-settings";
import { VoiceSettingsSection } from "@/features/settings/sections/voice-settings";
import { useTranslation } from "react-i18next";
import { useSettingsSubheadings } from "./use-settings-subheadings";
import { useSettingsScrollPadding } from "./use-settings-scroll-padding";
import { useSettingsSectionScroll } from "./use-settings-section-scroll";

interface SettingsPageProps {
  initialSectionId?: SettingsSectionId | null;
  initialTargetId?: string | null;
  onClose: () => void;
  onSearch: () => void;
}

interface PendingScrollRequest {
  sectionId: SettingsSectionId;
  behavior: ScrollBehavior;
  targetId?: string;
}

const SETTING_FOCUS_DURATION_MS = 1_800;

export function SettingsPage({
  initialSectionId,
  initialTargetId,
  onClose,
  onSearch,
}: SettingsPageProps) {
  const { t } = useTranslation();
  const developerMode = usePreference<boolean>(preferenceKeys.developerMode, false);
  const initialSection = initialSectionId ?? DEFAULT_SETTINGS_SECTION;
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(initialSection);
  const [scrollRequestVersion, setScrollRequestVersion] = useState(0);
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const { subheadings, activeSubheadingId, scrollToSubheading } = useSettingsSubheadings(
    scrollAreaRef,
    activeSection,
  );
  const { scrollToSectionTarget, releaseSectionTarget } = useSettingsSectionScroll(
    scrollAreaRef,
    setActiveSection,
  );
  const settingFocusTimeoutRef = useRef<ReturnType<typeof window.setTimeout> | null>(null);
  const pendingScrollRef = useRef<PendingScrollRequest | null>(null);
  const appliedInitialRequestRef = useRef({
    sectionId: initialSection,
    targetId: initialTargetId ?? null,
  });

  const settingsCategories = useMemo(
    () => getSettingsCategories(developerMode.value),
    [developerMode.value],
  );
  const activeCategory =
    settingsCategories.find((category) =>
      category.sections.some((section) => section.id === activeSection),
    ) ?? settingsCategories[0];
  const currentCategoryIndex = settingsCategories.findIndex(
    (category) => category.id === activeCategory?.id,
  );
  const visibleSections = useMemo(
    () =>
      (activeCategory?.sections ?? []).map((section) => ({
        categoryId: activeCategory?.id ?? DEFAULT_SETTINGS_CATEGORY,
        section,
      })),
    [activeCategory],
  );
  const nextCategory =
    currentCategoryIndex >= 0 ? settingsCategories[currentCategoryIndex + 1] : undefined;
  const scrollEndPadding = useSettingsScrollPadding(
    scrollAreaRef,
    contentRef,
    activeCategory?.id ?? DEFAULT_SETTINGS_CATEGORY,
  );

  const scrollToSection = useCallback(
    (sectionId: SettingsSectionId, behavior: ScrollBehavior, targetId?: string) => {
      const scroller = scrollAreaRef.current;
      const sectionElement = scroller?.querySelector<HTMLElement>(
        `[data-settings-section-id="${sectionId}"]`,
      );
      if (!scroller || !sectionElement) return false;

      const targetElement = targetId
        ? scroller.querySelector<HTMLElement>(`[data-setting-id="setting-${targetId}"]`)
        : null;
      scrollToSectionTarget(sectionId, targetElement ?? sectionElement, behavior);

      if (targetElement) {
        if (settingFocusTimeoutRef.current) {
          window.clearTimeout(settingFocusTimeoutRef.current);
        }
        scroller
          .querySelector<HTMLElement>('[data-setting-focused="true"]')
          ?.removeAttribute("data-setting-focused");
        targetElement.dataset.settingFocused = "true";
        targetElement.focus({ preventScroll: true });
        settingFocusTimeoutRef.current = window.setTimeout(() => {
          targetElement.removeAttribute("data-setting-focused");
          settingFocusTimeoutRef.current = null;
        }, SETTING_FOCUS_DURATION_MS);
      }

      return true;
    },
    [scrollToSectionTarget],
  );

  useEffect(() => {
    const appliedRequest = appliedInitialRequestRef.current;
    const nextTargetId = initialTargetId ?? null;
    if (
      appliedRequest.sectionId === initialSection &&
      appliedRequest.targetId === nextTargetId
    ) {
      return;
    }
    appliedInitialRequestRef.current = {
      sectionId: initialSection,
      targetId: nextTargetId,
    };
    pendingScrollRef.current = {
      sectionId: initialSection,
      behavior: "auto",
      targetId: initialTargetId ?? undefined,
    };
    setActiveSection(initialSection);
    setScrollRequestVersion((version) => version + 1);
  }, [initialSection, initialTargetId]);

  useEffect(() => {
    return () => {
      if (settingFocusTimeoutRef.current) {
        window.clearTimeout(settingFocusTimeoutRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (
      settingsCategories.some((category) =>
        category.sections.some((section) => section.id === activeSection),
      )
    ) {
      return;
    }

    const fallbackCategory = settingsCategories[0];
    if (!fallbackCategory) return;
    const fallbackSection = fallbackCategory.sections[0]?.id ?? DEFAULT_SETTINGS_SECTION;
    pendingScrollRef.current = { sectionId: fallbackSection, behavior: "auto" };
    setActiveSection(fallbackSection);
    setScrollRequestVersion((version) => version + 1);
  }, [activeSection, settingsCategories]);

  const didInitialScrollRef = useRef(false);
  useEffect(() => {
    if (didInitialScrollRef.current) return;
    didInitialScrollRef.current = true;
    scrollToSection(initialSection, "auto", initialTargetId ?? undefined);
  }, [initialSection, initialTargetId, scrollToSection]);

  const previousCategoryIdRef = useRef(activeCategory?.id);
  useLayoutEffect(() => {
    const categoryChanged = previousCategoryIdRef.current !== activeCategory?.id;
    previousCategoryIdRef.current = activeCategory?.id;
    if (categoryChanged && scrollAreaRef.current) {
      cancelSettingsScroll(scrollAreaRef.current);
      scrollAreaRef.current.scrollTo({ top: 0, behavior: "instant" });
    }
    const request = pendingScrollRef.current;
    if (!request) return;
    if (scrollToSection(request.sectionId, request.behavior, request.targetId)) {
      pendingScrollRef.current = null;
    }
  }, [activeCategory, activeSection, scrollRequestVersion, scrollToSection]);

  const selectSection = (sectionId: SettingsSectionId, behavior: ScrollBehavior = "smooth") => {
    pendingScrollRef.current = { sectionId, behavior };
    setActiveSection(sectionId);
    setScrollRequestVersion((version) => version + 1);
  };

  const handleSelectCategory = (categoryId: SettingsCategoryId) => {
    const nextCategory = settingsCategories.find((category) => category.id === categoryId);
    if (!nextCategory) return;
    const nextSection = nextCategory.sections[0]?.id ?? DEFAULT_SETTINGS_SECTION;
    selectSection(nextSection);
  };

  const handleSelectSection = (categoryId: SettingsCategoryId, sectionId: SettingsSectionId) => {
    if (!settingsCategories.some((category) => category.id === categoryId)) return;
    selectSection(sectionId);
  };

  if (!activeCategory) return null;

  return (
    <GlobalSettingsLayout
      activeCategory={activeCategory.id}
      activeSection={activeSection}
      categories={settingsCategories}
      subheadings={subheadings}
      activeSubheadingId={activeSubheadingId}
      onSelectSubheading={(id) => {
        releaseSectionTarget();
        scrollToSubheading(id);
      }}
      onClose={onClose}
      onSearch={onSearch}
      onSelectCategory={handleSelectCategory}
      onSelectSection={handleSelectSection}
      scrollAreaRef={scrollAreaRef}
    >
      <div ref={contentRef} className="min-w-0" data-settings-scroll-content>
        {visibleSections.map(({ categoryId, section }) => (
          <section
            key={section.id}
            className="min-w-0 scroll-mt-0 pb-14 last:pb-0"
            data-settings-category-id={categoryId}
            data-settings-section-id={section.id}
          >
            <SettingsStickyHeader
              icon={section.icon}
              sectionId={section.id}
              title={translateSettingsSectionLabel(t, section)}
            />
            <SettingsContentContainer
              className="pt-6"
              data-settings-section-content={section.id}
            >
              {renderSettingsSection(section.id, handleSelectSection)}
            </SettingsContentContainer>
          </section>
        ))}
        {nextCategory ? (
          <SettingsContentContainer className="mt-14 border-t border-border pt-8">
            <Button
              type="button"
              variant="outline"
              size="inline"
              className="w-full justify-between gap-4 rounded-xl border-border/70 bg-card px-5 py-4 text-left shadow-none"
              onClick={() => handleSelectCategory(nextCategory.id)}
            >
              <span className="min-w-0">
                <span className="block text-xs font-semibold uppercase tracking-[0.18em] text-muted-foreground">
                  {t("settings.nextCategory", { defaultValue: "Next category" })}
                </span>
                <span className="mt-1 block truncate text-base font-semibold text-foreground">
                  {translateSettingsCategoryLabel(t, nextCategory)}
                </span>
              </span>
              <ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground" />
            </Button>
          </SettingsContentContainer>
        ) : null}
      </div>
      <div aria-hidden="true" style={{ height: scrollEndPadding }} data-settings-scroll-padding />
    </GlobalSettingsLayout>
  );
}

function renderSettingsSection(
  sectionId: SettingsSectionId,
  onSelectSection: (categoryId: SettingsCategoryId, sectionId: SettingsSectionId) => void,
): ReactNode {
  switch (sectionId) {
    case "manage-accounts":
      return <AccountSettingsSection />;
    case "profile":
      return <AccountProfileSettingsSection />;
    case "privacy":
      return <AccountPrivacySettingsSection />;
    case "security":
      return <SecuritySettings />;
    case "emoticons":
      return <AccountEmoticonsSettingsSection />;
    case "soundboard":
      return <AccountSoundboardSettingsSection />;
    case "developer":
      return <AccountDeveloperSettingsSection />;
    case "general":
      return <GeneralSettingsSection />;
    case "shortcuts":
      return <KeyboardShortcutsSettingsSection />;
    case "appearance":
      return <AppearanceSettingsSection />;
    case "voice":
      return (
        <VoiceSettingsSection
          onConfigurePushToTalkShortcut={() =>
            onSelectSection("app-settings", "shortcuts")
          }
        />
      );
    case "notifications":
      return <NotificationsSettingsSection />;
    case "about":
      return <AboutSettingsSection />;
  }
}
