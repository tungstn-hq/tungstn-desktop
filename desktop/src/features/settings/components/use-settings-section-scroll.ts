import type { RefObject } from "react";
import type { SettingsSectionId } from "@/features/settings/model/settings-navigation";
import { useSettingsSectionScroll as useSharedSettingsSectionScroll } from "@/shared/settings-shell";

export function useSettingsSectionScroll(
  scrollAreaRef: RefObject<HTMLDivElement | null>,
  onSectionChange: (sectionId: SettingsSectionId) => void,
) {
  return useSharedSettingsSectionScroll(scrollAreaRef, onSectionChange);
}
