export const commandIds = {
  commandPaletteToggle: "commandPalette.toggle",
  composerFocus: "composer.focus",
  showKeyboardShortcuts: "shortcuts.show",
  dialogClose: "dialog.close",
  inboxOpen: "inbox.open",
  roomMarkAsRead: "room.markAsRead",
  roomOpenNextUnread: "room.openNextUnread",
  roomSearchMessages: "room.searchMessages",
  settingsClose: "settings.close",
  settingsOpen: "settings.open",
  voiceToggleMute: "voice.toggleMute",
  voiceToggleDeafen: "voice.toggleDeafen",
  voiceLeaveCall: "voice.leaveCall",
  voicePushToTalk: "voice.pushToTalk",
  soundboardFavorite1: "soundboard.favorite.1",
  soundboardFavorite2: "soundboard.favorite.2",
  soundboardFavorite3: "soundboard.favorite.3",
  soundboardFavorite4: "soundboard.favorite.4",
  soundboardFavorite5: "soundboard.favorite.5",
  soundboardFavorite6: "soundboard.favorite.6",
  soundboardFavorite7: "soundboard.favorite.7",
  soundboardFavorite8: "soundboard.favorite.8",
  soundboardStopAll: "soundboard.stopAll",
} as const;

export type CommandId = typeof commandIds[keyof typeof commandIds];

export const soundboardFavoriteCommandIds = [
  commandIds.soundboardFavorite1,
  commandIds.soundboardFavorite2,
  commandIds.soundboardFavorite3,
  commandIds.soundboardFavorite4,
  commandIds.soundboardFavorite5,
  commandIds.soundboardFavorite6,
  commandIds.soundboardFavorite7,
  commandIds.soundboardFavorite8,
] as const;

export const soundboardGlobalShortcutCommandIds: readonly CommandId[] = [
  ...soundboardFavoriteCommandIds,
  commandIds.soundboardStopAll,
];
