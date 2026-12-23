import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import { hasOpenShortcutModal } from "@/core/shortcuts/shortcut-manager";

function roomSearchTarget() {
  if (hasOpenShortcutModal()) return null;
  const element = document.querySelector<HTMLInputElement | HTMLButtonElement>(
    '[data-room-main] [data-command-target="message-search"]',
  );
  if (!element || element.disabled || element.closest("[hidden], [inert]")) return null;
  if (element.checkVisibility && !element.checkVisibility({ visibilityProperty: true })) return null;
  return element;
}

export const searchMessagesCommand: AppCommand = {
  id: commandIds.roomSearchMessages,
  title: "Search messages",
  domain: "room",
  allowInEditable: true,
  canRun: () => Boolean(roomSearchTarget()),
  run: () => {
    const target = roomSearchTarget();
    if (!target) return;
    if (target instanceof HTMLButtonElement) {
      target.click();
    } else {
      target.focus({ preventScroll: true });
    }
  },
};
