import type { SettingsTabDefinition } from "./settings-tab-definition";

export interface ResolvedSettingsTab<TContext extends object, TId extends string = string>
  extends SettingsTabDefinition<TContext, TId> {
  enabled: boolean;
}

export function resolveSettingsTabs<TContext extends object, TId extends string>(
  tabs: ReadonlyArray<SettingsTabDefinition<TContext, TId>>,
  context: TContext,
): ResolvedSettingsTab<TContext, TId>[] {
  return tabs
    .filter((tab) => tab.isVisible?.(context) ?? true)
    .map((tab) => ({
      ...tab,
      enabled: tab.isEnabled?.(context) ?? true,
    }))
    .sort((a, b) => a.order - b.order);
}

export function resolveActiveSettingsTabId<TContext extends object, TId extends string>(
  tabs: ReadonlyArray<ResolvedSettingsTab<TContext, TId>>,
  activeTabId: TId | null,
): TId | null {
  const activeTab = activeTabId
    ? tabs.find((tab) => tab.id === activeTabId && tab.enabled)
    : undefined;
  return activeTab?.id ?? tabs.find((tab) => tab.enabled)?.id ?? tabs[0]?.id ?? null;
}

