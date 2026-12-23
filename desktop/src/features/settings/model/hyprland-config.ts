import type { CommandId } from "@/core/commands/ids";
import { nativeTriggerParts } from "./shortcut-triggers";

export type HyprlandConfigSyntax = "lua" | "hyprlang";

export interface HyprlandShortcutSetting {
  commandId: CommandId;
  preferredTrigger: string | null;
  enabled: boolean;
}

const HYPRLAND_GLOBAL_SHORTCUT_APP_ID = "chat.tungstn";

export function buildHyprlandConfig(
  settings: readonly HyprlandShortcutSetting[],
  syntax: HyprlandConfigSyntax = "hyprlang",
): string {
  return settings
    .filter((setting) => setting.enabled)
    .map((setting) => portalTriggerToHyprlandBind(setting, syntax))
    .filter((line): line is string => line !== null)
    .join("\n");
}

function portalTriggerToHyprlandBind(
  setting: HyprlandShortcutSetting,
  syntax: HyprlandConfigSyntax,
): string | null {
  if (!setting.enabled) return null;
  if (!setting.preferredTrigger) return null;

  const parts = nativeTriggerParts(setting.preferredTrigger);
  const key = parts.at(-1);
  if (!key) return null;

  const modifiers = parts
    .slice(0, -1)
    .map(hyprlandModifierName)
    .filter((modifier): modifier is string => modifier !== null);
  const hyprlandKey = hyprlandKeyName(key);
  if (syntax === "lua") {
    const keyText = [...modifiers, hyprlandKey].join(" + ");
    return formatLuaHyprlandBind(
      keyText,
      hyprlandLuaDispatcher(setting.commandId),
      { non_consuming: hyprlandKey.startsWith("mouse:") },
    );
  }

  const modifierText = modifiers.join("_");
  return formatHyprlangBind(
    modifierText,
    hyprlandKey,
    hyprlandDispatcher(setting.commandId),
    { nonConsuming: hyprlandKey.startsWith("mouse:") },
  );
}

function hyprlandLuaDispatcher(commandId: CommandId): string {
  return `hl.dsp.global(${luaStringLiteral(hyprlandGlobalShortcutId(commandId))})`;
}

function hyprlandDispatcher(commandId: CommandId): string {
  return `global, ${hyprlandGlobalShortcutId(commandId)}`;
}

function hyprlandGlobalShortcutId(commandId: CommandId): string {
  return `${HYPRLAND_GLOBAL_SHORTCUT_APP_ID}:${commandId}`;
}

function formatLuaHyprlandBind(
  keyText: string,
  dispatcher: string,
  options: { non_consuming?: boolean },
): string {
  const optionEntries = options.non_consuming ? ["non_consuming = true"] : [];
  const bind = `hl.bind(${luaStringLiteral(keyText)}, ${dispatcher}`;
  if (optionEntries.length === 0) return `${bind})`;
  return `${bind}, {\n${optionEntries.map((entry) => `    ${entry},`).join("\n")}\n})`;
}

function formatHyprlangBind(
  modifierText: string,
  key: string,
  dispatcher: string,
  flags: { nonConsuming?: boolean },
): string {
  const bindFlags = flags.nonConsuming ? "n" : "";
  return `bind${bindFlags} = ${modifierText}, ${key}, ${dispatcher}`;
}

function luaStringLiteral(value: string): string {
  return `"${value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")}"`;
}

function hyprlandModifierName(modifier: string): string | null {
  switch (modifier.toLowerCase()) {
    case "control":
    case "ctrl":
    case "mod":
    case "commandorcontrol":
    case "primary":
      return "CTRL";
    case "shift":
      return "SHIFT";
    case "alt":
    case "option":
      return "ALT";
    case "meta":
    case "super":
    case "command":
    case "logo":
      return "SUPER";
    default:
      return modifier.toUpperCase();
  }
}

function hyprlandKeyName(key: string): string {
  if (key.startsWith("MouseButton")) {
    const button = Number(key.slice("MouseButton".length));
    if (Number.isInteger(button) && button >= 0) return `mouse:${272 + button}`;
  }
  switch (key.toLowerCase()) {
    case "up":
      return "UP";
    case "down":
      return "DOWN";
    case "left":
      return "LEFT";
    case "right":
      return "RIGHT";
    case "space":
      return "SPACE";
    case "mouseleft":
      return "mouse:272";
    case "mouseright":
      return "mouse:273";
    case "mousemiddle":
      return "mouse:274";
    case "mouseback":
      return "mouse:275";
    case "mouseforward":
      return "mouse:276";
    default:
      return key.length === 1 ? key.toUpperCase() : key;
  }
}
