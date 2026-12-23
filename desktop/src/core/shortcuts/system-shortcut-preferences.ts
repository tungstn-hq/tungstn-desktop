import { commandIds, type CommandId } from "@/core/commands/ids";

export interface SystemShortcutSetting {
  commandId: CommandId;
  preferredTrigger: string | null;
  enabled: boolean;
}

export const defaultSystemShortcutSettings: SystemShortcutSetting[] = [
  {
    commandId: commandIds.voiceToggleMute,
    preferredTrigger: "CTRL+SHIFT+m",
    enabled: true,
  },
  {
    commandId: commandIds.voiceToggleDeafen,
    preferredTrigger: "CTRL+SHIFT+d",
    enabled: true,
  },
  {
    commandId: commandIds.voiceLeaveCall,
    preferredTrigger: "CTRL+SHIFT+h",
    enabled: true,
  },
  {
    commandId: commandIds.voicePushToTalk,
    preferredTrigger: null,
    enabled: true,
  },
];

export const defaultPushToTalkSystemShortcutSetting: SystemShortcutSetting = {
  commandId: commandIds.voicePushToTalk,
  preferredTrigger: null,
  enabled: true,
};

export const defaultSystemShortcutSettingsJson = serializeSystemShortcutSettings(
  defaultSystemShortcutSettings,
);

export function parseSystemShortcutSettings(
  raw: unknown,
): SystemShortcutSetting[] {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return defaultSystemShortcutSettings;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return defaultSystemShortcutSettings;
  }

  if (!Array.isArray(parsed)) return defaultSystemShortcutSettings;

  const commandValues = new Set<string>(Object.values(commandIds));
  const seen = new Set<CommandId>();
  const settings: SystemShortcutSetting[] = [];
  for (const item of parsed) {
    if (typeof item !== "object" || item === null) continue;
    const commandId = (item as { commandId?: unknown }).commandId;
    if (typeof commandId !== "string" || !commandValues.has(commandId)) {
      continue;
    }
    if (seen.has(commandId as CommandId)) continue;
    seen.add(commandId as CommandId);
    const preferredTrigger = (item as { preferredTrigger?: unknown })
      .preferredTrigger;
    settings.push({
      commandId: commandId as CommandId,
      preferredTrigger:
        typeof preferredTrigger === "string" &&
        preferredTrigger.trim().length > 0
          ? preferredTrigger
          : null,
      enabled: (item as { enabled?: unknown }).enabled !== false,
    });
  }
  return settings;
}

export function serializeSystemShortcutSettings(
  settings: readonly SystemShortcutSetting[],
): string {
  return JSON.stringify(
    settings.map((setting) => ({
      commandId: setting.commandId,
      preferredTrigger: setting.preferredTrigger,
      enabled: setting.enabled,
    })),
  );
}

export function systemShortcutIsActive(setting: SystemShortcutSetting): boolean {
  return (
    setting.enabled &&
    typeof setting.preferredTrigger === "string" &&
    setting.preferredTrigger.trim().length > 0
  );
}
