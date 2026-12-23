import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { sidebarItemStackClassName } from "@/components/ui/sidebar-item-styles";
import type { ResolvedSettingsTab } from "../model/settings-tab-resolution";
import { SettingsNavItem } from "./settings-nav-item";
import { SettingsSidebarHeader } from "./settings-sidebar-header";

interface SettingsTabSidebarProps<TContext extends object, TId extends string> {
  activeTabId: TId | null;
  categoryDetails?: ReactNode;
  categoryLabel: string;
  onBack: () => void;
  onSelectTab: (tabId: TId) => void;
  tabs: ReadonlyArray<ResolvedSettingsTab<TContext, TId>>;
  title: string;
}

export function SettingsTabSidebar<TContext extends object, TId extends string>({
  activeTabId,
  categoryDetails,
  categoryLabel,
  onBack,
  onSelectTab,
  tabs,
  title,
}: SettingsTabSidebarProps<TContext, TId>) {
  const { t } = useTranslation();
  const firstEnabledTab = tabs.find((tab) => tab.enabled);

  return (
    <>
      <SettingsSidebarHeader onBack={onBack} title={title} />

      <nav className="min-h-0 flex-1 overflow-y-auto p-4 pb-12">
        <div className="space-y-2">
          <SettingsNavItem
            kind="category"
            onClick={() => firstEnabledTab && onSelectTab(firstEnabledTab.id)}
            className="text-foreground"
            data-settings-sidebar-category
            title={categoryLabel}
          >
            <span className="truncate">{categoryLabel}</span>
          </SettingsNavItem>

          {categoryDetails && (
            <div data-settings-sidebar-category-details>{categoryDetails}</div>
          )}

          <div className={sidebarItemStackClassName}>
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTabId === tab.id;

              return (
                <SettingsNavItem
                  key={tab.id}
                  onClick={() => onSelectTab(tab.id)}
                  disabled={!tab.enabled}
                  selected={isActive}
                >
                  <Icon className="h-4 w-4" />
                  {t(tab.labelKey, { defaultValue: tab.labelDefault })}
                </SettingsNavItem>
              );
            })}
          </div>
        </div>
      </nav>
    </>
  );
}
