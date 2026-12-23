import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { useSettingsScrollPadding } from "../hooks/use-settings-scroll-padding";
import { useSettingsSectionScroll } from "../hooks/use-settings-section-scroll";
import type { SettingsTabDefinition } from "../model/settings-tab-definition";
import {
  resolveActiveSettingsTabId,
  resolveSettingsTabs,
} from "../model/settings-tab-resolution";
import { SettingsContentContainer } from "./settings-content-container";
import { SettingsLayout } from "./settings-layout";
import { SettingsStickyHeader } from "./settings-sticky-header";
import { SettingsTabSidebar } from "./settings-tab-sidebar";

interface SettingsSurfaceProps<TContext extends object, TId extends string> {
  beforePanel?: ReactNode;
  context: TContext;
  categoryDetails?: ReactNode;
  categoryLabel: string;
  defaultTabId: TId;
  onBack: () => void;
  tabs: ReadonlyArray<SettingsTabDefinition<TContext, TId>>;
  title: string;
}

export function SettingsSurface<TContext extends object, TId extends string>({
  beforePanel,
  context,
  categoryDetails,
  categoryLabel,
  defaultTabId,
  onBack,
  tabs,
  title,
}: SettingsSurfaceProps<TContext, TId>) {
  const { t } = useTranslation();
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [activeTabId, setActiveTabId] = useState<TId | null>(defaultTabId);
  const resolvedTabs = resolveSettingsTabs(tabs, context);
  const resolvedActiveTabId = resolveActiveSettingsTabId(resolvedTabs, activeTabId);
  const renderedTabs = resolvedTabs.filter((tab) => tab.enabled);
  const renderedTabsKey = renderedTabs.map((tab) => tab.id).join("|");

  const handleSectionChange = useCallback((sectionId: TId) => {
    setActiveTabId((previous) => (previous === sectionId ? previous : sectionId));
  }, []);

  const { scrollToSectionTarget } = useSettingsSectionScroll(
    scrollAreaRef,
    handleSectionChange,
  );
  const scrollEndPadding = useSettingsScrollPadding(
    scrollAreaRef,
    contentRef,
    renderedTabsKey,
    { alignTarget: "section" },
  );

  useEffect(() => {
    if (resolvedActiveTabId !== activeTabId) {
      setActiveTabId(resolvedActiveTabId);
    }
  }, [activeTabId, resolvedActiveTabId]);

  const scrollToTab = useCallback((tabId: TId) => {
    const scroller = scrollAreaRef.current;
    const sectionElement = Array.from(
      scroller?.querySelectorAll<HTMLElement>("[data-settings-section-id]") ?? [],
    ).find((element) => element.dataset.settingsSectionId === tabId);
    if (!scroller || !sectionElement) return;

    setActiveTabId(tabId);
    scrollToSectionTarget(tabId, sectionElement, "smooth");
  }, [scrollToSectionTarget]);

  return (
    <SettingsLayout
      scrollAreaRef={scrollAreaRef}
      sidebar={(
        <SettingsTabSidebar
          activeTabId={resolvedActiveTabId}
          categoryDetails={categoryDetails}
          categoryLabel={categoryLabel}
          onBack={onBack}
          onSelectTab={scrollToTab}
          tabs={resolvedTabs}
          title={title}
        />
      )}
      sidebarClassName="w-56"
    >
      <div ref={contentRef} className="min-w-0" data-settings-scroll-content>
        {renderedTabs.map((tab, index) => {
          const TabComponent = tab.Component;
          return (
            <section
              key={tab.id}
              className="min-w-0 scroll-mt-0 pb-14 last:pb-0"
              data-settings-section-id={tab.id}
            >
              <SettingsStickyHeader
                icon={tab.icon}
                sectionId={tab.id}
                title={t(tab.labelKey, { defaultValue: tab.labelDefault })}
              />
              <SettingsContentContainer
                className="space-y-4 pt-6"
                data-settings-section-content={tab.id}
              >
                {tab.description && (
                  <p className="break-words text-sm text-muted-foreground" data-settings-section-description={tab.id}>
                    {t(tab.description.key, { defaultValue: tab.description.defaultValue })}
                  </p>
                )}
                {index === 0 ? beforePanel : null}
                <TabComponent {...context} />
              </SettingsContentContainer>
            </section>
          );
        })}
      </div>
      <div aria-hidden="true" style={{ height: scrollEndPadding }} data-settings-scroll-padding />
    </SettingsLayout>
  );
}
