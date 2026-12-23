import type { PushRule, RoomNotificationModeSetting } from "@/core/types";
import type { TFunction } from "i18next";

export const roomNotificationModeOptions = [
  "Default",
  "Notify",
  "MentionsOnly",
  "DontNotify",
] as const satisfies readonly RoomNotificationModeSetting[];

export function roomNotificationModeLabel(t: TFunction, mode: RoomNotificationModeSetting): string {
  if (mode === "Default") return t("roomSettings.notifications.modes.default", { defaultValue: "Default" });
  if (mode === "Notify") return t("roomSettings.notifications.modes.all", { defaultValue: "All messages" });
  if (mode === "MentionsOnly") return t("roomSettings.notifications.modes.mentions", { defaultValue: "Mentions and keywords" });
  return t("roomSettings.notifications.modes.mute", { defaultValue: "Mute" });
}

export function pushRuleLabel(t: TFunction, pushRule: PushRule): string {
  if (pushRule === "DontNotify") return t("roomSettings.notifications.muted", { defaultValue: "Muted" });
  return roomNotificationModeLabel(t, pushRule);
}

export function roomNotificationModeDescription(t: TFunction, mode: RoomNotificationModeSetting): string {
  if (mode === "Default") return t("roomSettings.notifications.descriptions.default", { defaultValue: "Use your account’s notification rule for this room type." });
  if (mode === "Notify") return t("roomSettings.notifications.descriptions.all", { defaultValue: "Notify for every message in this room." });
  if (mode === "MentionsOnly") return t("roomSettings.notifications.descriptions.mentions", { defaultValue: "Notify only for mentions and keyword matches." });
  return t("roomSettings.notifications.descriptions.mute", { defaultValue: "Suppress notifications from this room." });
}

export function formatNotificationCount(value: number): string {
  return new Intl.NumberFormat().format(value);
}
