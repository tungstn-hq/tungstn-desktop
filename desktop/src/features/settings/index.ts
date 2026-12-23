export { SettingsPage } from "./components/settings-page";
export {
  getRegisteredSettings,
  settings,
  translateSettingTitle,
} from "./model/settings-registry";
export { useRegisteredSettings } from "./model/use-registered-settings";
export { useToggleSetting } from "./model/use-toggle-setting";
export {
  getSettingsCategories,
  type SettingsSectionDefinition,
  type SettingsSectionId,
} from "./model/settings-navigation";
export { translateSettingsSectionLabel } from "./model/settings-i18n";
export type {
  RouteSettingDefinition,
  SettingDefinition,
  ToggleSettingDefinition,
} from "./model/settings-registry";
