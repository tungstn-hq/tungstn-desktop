import type { RefObject } from "react";
import type { SettingsCategoryId } from "@/features/settings/model/settings-navigation";
import {
  SETTINGS_SUBHEADING_SCROLL_PADDING,
  useSettingsScrollPadding as useSharedSettingsScrollPadding,
} from "@/shared/settings-shell";

export { SETTINGS_SUBHEADING_SCROLL_PADDING };

export function useSettingsScrollPadding(
  scrollAreaRef: RefObject<HTMLDivElement | null>,
  contentRef: RefObject<HTMLDivElement | null>,
  categoryId: SettingsCategoryId,
) {
  return useSharedSettingsScrollPadding(scrollAreaRef, contentRef, categoryId);
}
