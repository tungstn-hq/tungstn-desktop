import type { ReactNode, Ref, UIEventHandler } from "react";
import { Search } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { sidebarItemStackClassName } from "@/components/ui/sidebar-item-styles";
import { SettingsLayout, SettingsNavItem, SettingsSidebarHeader } from "@/shared/settings-shell";
import type {
  SettingsCategoryDefinition,
  SettingsCategoryId,
  SettingsSectionId,
  SettingsSubheadingDefinition,
} from "@/features/settings/model/settings-navigation";
import {
  translateSettingsCategoryLabel,
  translateSettingsSectionLabel,
} from "@/features/settings/model/settings-i18n";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { SettingsSubheadingNav } from "./settings-subheading-nav";

interface GlobalSettingsLayoutProps {
  children: ReactNode;
  activeCategory: SettingsCategoryId;
  activeSection: SettingsSectionId;
  categories: SettingsCategoryDefinition[];
  subheadings: SettingsSubheadingDefinition[];
  activeSubheadingId: string | null;
  onSelectSubheading: (id: string) => void;
  onClose: () => void;
  onSearch: () => void;
  onContentScroll?: UIEventHandler<HTMLDivElement>;
  onSelectCategory: (categoryId: SettingsCategoryId) => void;
  onSelectSection: (
    categoryId: SettingsCategoryId,
    sectionId: SettingsSectionId,
  ) => void;
  scrollAreaRef?: Ref<HTMLDivElement>;
}

export function GlobalSettingsLayout({
  activeCategory,
  activeSection,
  categories,
  subheadings,
  activeSubheadingId,
  onSelectSubheading,
  onClose,
  onSearch,
  onContentScroll,
  onSelectCategory,
  onSelectSection,
  scrollAreaRef,
  children,
}: GlobalSettingsLayoutProps) {
  return (
    <SettingsLayout
      onContentScroll={onContentScroll}
      scrollAreaRef={scrollAreaRef}
      sidebar={(
        <GlobalSettingsSidebar
          activeCategory={activeCategory}
          activeSection={activeSection}
          categories={categories}
          subheadings={subheadings}
          activeSubheadingId={activeSubheadingId}
          onSelectSubheading={onSelectSubheading}
          onClose={onClose}
          onSearch={onSearch}
          onSelectCategory={onSelectCategory}
          onSelectSection={onSelectSection}
        />
      )}
    >
      {children}
    </SettingsLayout>
  );
}

type GlobalSettingsSidebarProps = Pick<
  GlobalSettingsLayoutProps,
  | "activeCategory"
  | "activeSection"
  | "categories"
  | "subheadings"
  | "activeSubheadingId"
  | "onSelectSubheading"
  | "onClose"
  | "onSearch"
  | "onSelectCategory"
  | "onSelectSection"
>;

function GlobalSettingsSidebar({
  activeCategory,
  activeSection,
  categories,
  subheadings,
  activeSubheadingId,
  onSelectSubheading,
  onClose,
  onSearch,
  onSelectCategory,
  onSelectSection,
}: GlobalSettingsSidebarProps) {
  const { t } = useTranslation();

  return (
    <>
      <SettingsSidebarHeader
        action={(
          <SimpleTooltip content={t("settings.layout.search", {
              defaultValue: "Search settings",
            })}>
            <Button
              variant="ghost"
              size="icon"
              className="text-muted-foreground"
              onClick={onSearch}
              aria-label={t("settings.layout.search", {
                defaultValue: "Search settings",
              })}
            >
              <Search className="h-4 w-4" />
            </Button>
          </SimpleTooltip>
        )}
        onBack={onClose}
        title={t("settings.layout.title", { defaultValue: "Settings" })}
      />
      <nav className="min-h-0 flex-1 space-y-6 overflow-y-auto p-4 pb-12">
        {categories.map((category) => (
          <div key={category.id} className="space-y-2">
            <SettingsNavItem
              kind="category"
              selected={activeCategory === category.id}
              onClick={() => onSelectCategory(category.id)}
            >
              {translateSettingsCategoryLabel(t, category)}
            </SettingsNavItem>
            <div className={sidebarItemStackClassName}>
              {category.sections.map((section) => (
                <div key={section.id}>
                  <SettingsNavItem
                    selected={activeSection === section.id}
                    onClick={() => onSelectSection(category.id, section.id)}
                  >
                    <section.icon className="h-4 w-4" />
                    {translateSettingsSectionLabel(t, section)}
                  </SettingsNavItem>
                  {activeSection === section.id && (
                    <SettingsSubheadingNav
                      sectionId={section.id}
                      subheadings={subheadings}
                      activeSubheadingId={activeSubheadingId}
                      onSelect={onSelectSubheading}
                    />
                  )}
                </div>
              ))}
            </div>
          </div>
        ))}
      </nav>
    </>
  );
}
