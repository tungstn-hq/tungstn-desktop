import type { TFunction } from "i18next";
import { commandIds } from "./ids";
import type { AppCommand } from "./types";

export function translateCommandTitle(t: TFunction, command: AppCommand): string {
  switch (command.id) {
    case commandIds.inboxOpen: return t("shortcuts.commands.inboxOpen", { defaultValue: "Open Inbox" });
    case commandIds.roomMarkAsRead: return t("shortcuts.commands.roomMarkAsRead", { defaultValue: "Mark current room as read" });
    case commandIds.roomOpenNextUnread: return t("shortcuts.commands.roomOpenNextUnread", { defaultValue: "Open next unread room" });
    case commandIds.settingsClose: return t("shortcuts.commands.settingsClose", { defaultValue: "Close settings" });
    case commandIds.settingsOpen: return t("shortcuts.commands.settingsOpen", { defaultValue: "Open settings" });
    case commandIds.dialogClose: return t("shortcuts.commands.dialogClose", { defaultValue: "Close dialog" });
    case commandIds.showKeyboardShortcuts: return t("shortcuts.commands.showKeyboardShortcuts", { defaultValue: "Show keyboard shortcuts" });
    case commandIds.commandPaletteToggle: return t("shortcuts.commands.commandPaletteToggle", { defaultValue: "Toggle command palette" });
    case commandIds.composerFocus: return t("shortcuts.commands.composerFocus", { defaultValue: "Focus composer" });
    case commandIds.roomSearchMessages: return t("shortcuts.commands.roomSearchMessages", { defaultValue: "Search messages" });
    case commandIds.voiceLeaveCall: return t("shortcuts.commands.voiceLeaveCall", { defaultValue: "Leave voice call" });
    case commandIds.voicePushToTalk: return t("shortcuts.commands.voicePushToTalk", { defaultValue: "Push to talk" });
    case commandIds.voiceToggleDeafen: return t("shortcuts.commands.voiceToggleDeafen", { defaultValue: "Toggle deafen" });
    case commandIds.voiceToggleMute: return t("shortcuts.commands.voiceToggleMute", { defaultValue: "Toggle mute" });
    case commandIds.soundboardFavorite1: return t("shortcuts.commands.soundboardFavorite1", { defaultValue: "Play favorite sound 1" });
    case commandIds.soundboardFavorite2: return t("shortcuts.commands.soundboardFavorite2", { defaultValue: "Play favorite sound 2" });
    case commandIds.soundboardFavorite3: return t("shortcuts.commands.soundboardFavorite3", { defaultValue: "Play favorite sound 3" });
    case commandIds.soundboardFavorite4: return t("shortcuts.commands.soundboardFavorite4", { defaultValue: "Play favorite sound 4" });
    case commandIds.soundboardFavorite5: return t("shortcuts.commands.soundboardFavorite5", { defaultValue: "Play favorite sound 5" });
    case commandIds.soundboardFavorite6: return t("shortcuts.commands.soundboardFavorite6", { defaultValue: "Play favorite sound 6" });
    case commandIds.soundboardFavorite7: return t("shortcuts.commands.soundboardFavorite7", { defaultValue: "Play favorite sound 7" });
    case commandIds.soundboardFavorite8: return t("shortcuts.commands.soundboardFavorite8", { defaultValue: "Play favorite sound 8" });
    case commandIds.soundboardStopAll: return t("shortcuts.commands.soundboardStopAll", { defaultValue: "Stop all soundboard audio" });
    default: return command.title;
  }
}
