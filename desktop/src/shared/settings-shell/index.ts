export { SettingsSection } from "./components/settings-section";
export { SettingsPanel, SettingsPanelHeading } from "./components/settings-panel";
export { SettingsChoiceButton } from "./components/settings-choice-button";
export { SettingsCardShell } from "./components/settings-card-shell";
export { SettingsContentContainer } from "./components/settings-content-container";
export { SettingsControlRow } from "./components/settings-control-row";
export { SettingsFieldRow } from "./components/settings-field-row";
export { SettingsLayout } from "./components/settings-layout";
export { SettingsNavItem } from "./components/settings-nav-item";
export { SettingsOverlayFrame } from "./components/settings-overlay-frame";
export { SettingsSidebarHeader } from "./components/settings-sidebar-header";
export { SettingsStickyHeader } from "./components/settings-sticky-header";
export { SettingsSubsection } from "./components/settings-subsection";
export { SettingsSurface } from "./components/settings-surface";
export { SettingsTabSidebar } from "./components/settings-tab-sidebar";
export { SettingsToggleRow, type SettingsToggleRowProps } from "./components/settings-toggle-row";
export {
  SETTINGS_SUBHEADING_SCROLL_PADDING,
  useSettingsScrollPadding,
  type UseSettingsScrollPaddingOptions,
} from "./hooks/use-settings-scroll-padding";
export { useSettingsSectionScroll } from "./hooks/use-settings-section-scroll";
export {
  animateSettingsScroll,
  cancelSettingsScroll,
  computeSettingsScrollDurationMs,
  isSettingsScrollAnimating,
  prefersReducedMotion,
  type AnimateSettingsScrollOptions,
} from "./lib/settings-smooth-scroll";
export type { SettingsTabDefinition } from "./model/settings-tab-definition";
export {
  resolveActiveSettingsTabId,
  resolveSettingsTabs,
} from "./model/settings-tab-resolution";
export type { ResolvedSettingsTab } from "./model/settings-tab-resolution";
