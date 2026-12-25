export const preferenceKeys = {
  showUsernameStyles: "ui.show_username_styles",
  colorNamesByRole: "ui.color_names_by_role",
  animateUsernameGradients: "ui.animate_username_gradients",
  showMemberCardBackgrounds: "ui.show_member_card_backgrounds",
  appScale: "ui.app_scale",
  askBeforeDeletingMessages: "chat.confirm_delete",
  autoLoadRemoteGifLinks: "media.auto_load_remote_gif_links",
  autoplayGifs: "media.autoplay_gifs",
  autoFocusMessageInput: "chat.auto_focus_message_input",
  automaticallyOpenSpace: "navigation.auto_open_space",
  rememberLastOpenRoom: "navigation.remember_last_open_room",
  developerMode: "app.developer_mode",
  startupView: "app.startup_view",
  accountPrivacyMarkRead: (clientId: string) => `accounts.${clientId}.privacy.mark_read`,
  accountPrivacyReadReceipts: (clientId: string) => `accounts.${clientId}.privacy.read_receipts`,
  accountPrivacyShowReadReceipts: (clientId: string) =>
    `accounts.${clientId}.privacy.show_read_receipts`,
  accountPrivacyUrlTrackingCleanup: (clientId: string) => `accounts.${clientId}.privacy.url_tracking_cleanup`,
  accountPrivacyTypingIndicators: (clientId: string) =>
    `accounts.${clientId}.privacy.typing_indicators`,
  accountEmojiEagerCache: (clientId: string) => `accounts.${clientId}.emoji.eager_cache`,
  accountRepairParticipation: (clientId: string) =>
    `accounts.${clientId}.emoji.repair_participation`,
  showNotificationPreview: "notifications.show_message_preview",
  desktopNotificationsEnabled: "notifications.desktop_enabled",
  notificationAudioEnabled: "notifications.audio_enabled",
  notificationAudioOnlyWhenUnfocused: "notifications.audio_only_when_unfocused",
  notificationAudioVolume: "notifications.audio_volume",
  followSystemTheme: "ui.follow_system_theme",
  gifSearchAuthMode: "media.gif_search_auth_mode",
  gifSearchMatrixAuth: "media.gif_search_matrix_auth",
  gifSearchUrl: "media.gif_search_url",
  collapseImagesByDefault: "media.collapse_images_by_default",
  membersSidebarOpen: "chat.members_sidebar_open",
  notificationLevel: "notifications.level",
  notificationSoundMessage: "notifications.sound.message",
  notificationSoundMention: "notifications.sound.mention",
  notificationSoundIncomingCall: "notifications.sound.call_incoming",
  notificationSoundOutgoingCall: "notifications.sound.call_outgoing",
  roomNotificationSound: (clientId: string, roomId: string) =>
    `accounts.${clientId}.rooms.${roomId}.notifications.sound.message`,
  notificationAudioSuppressedByPresence: "notifications.audio_suppressed_by_presence",
  audioInputDeviceId: "audio.input_device_id",
  audioOutputDeviceId: "audio.output_device_id",
  videoInputDeviceId: "video.input_device_id",
  repairParticipation: "emoji.repair_participation",
  previewMediaInPrivateRooms: "media.preview_in_private",
  previewMediaInPublicRooms: "media.preview_in_public",
  showRoomAvatars: "media.show_room_avatars",
  tenorGifSearch: "media.tenor_gif_search",
  textScale: "ui.text_scale",
  theme: "ui.theme",
  themePreset: "ui.theme_preset",
  useSystemColors: "ui.use_system_colors",
  useExternalThemeFile: "ui.use_external_theme_file",
  transparentMaterial: "ui.transparent_material",
  themeCustomColors: "ui.theme_custom_colors",
  urlPreviewInEncryptedChats: "media.url_preview_in_encrypted_chats",
  voipNoiseGate: "voip.noise_gate",
  voipNoiseGateThreshold: "voip.noise_gate_threshold",
  voipBitrate: "voip.bitrate",
  voipFramerate: "voip.framerate",
  voipCodec: "voip.codec",
  voipResolution: "voip.resolution",
  voipVideoAdaptation: "voip.video_adaptation",
  voipVideoDebugOverlay: "voip.video_debug_overlay",
  voipPauseLocalPreviewWhenUnfocused: "voip.pause_local_preview_when_unfocused",
  voipPushToTalkEnabled: "voip.push_to_talk_enabled",
  keyboardShortcuts: "shortcuts.keyboard_bindings",
  systemShortcuts: "shortcuts.system_bindings",
  nativeGlobalShortcutsEnabled: "shortcuts.native_global_shortcuts_enabled",
  pushToTalkSystemShortcutMigrated: "shortcuts.system_bindings.push_to_talk_migrated",
} as const;

const machinePreferenceKeys = new Set<string>([
  preferenceKeys.keyboardShortcuts,
  preferenceKeys.systemShortcuts,
  preferenceKeys.nativeGlobalShortcutsEnabled,
  preferenceKeys.voipPushToTalkEnabled,
  preferenceKeys.pushToTalkSystemShortcutMigrated,
  preferenceKeys.transparentMaterial,
]);

export function isMachinePreferenceKey(key: string): boolean {
  return machinePreferenceKeys.has(key);
}

export function accountScopedPreferenceKey(clientId: string, key: string): string {
  if (isMachinePreferenceKey(key) || key.startsWith("accounts.")) return key;
  return `accounts.${clientId}.${key}`;
}

export function preferenceStorageKey(
  key: string,
  clientId: string | null,
): string {
  if (!clientId || isMachinePreferenceKey(key) || key.startsWith("accounts.")) {
    return key;
  }
  return accountScopedPreferenceKey(clientId, key);
}
