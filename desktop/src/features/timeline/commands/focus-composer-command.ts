import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";

const COMPOSER_TARGET_SELECTOR = "[data-command-target='composer-input']";

function composerTarget() {
  const scope = document.activeElement?.closest("[data-thread-root-id], [data-room-main]")
    ?? document.querySelector("[data-thread-root-id]") ?? document;
  const selector = `[data-message-composer] ${COMPOSER_TARGET_SELECTOR}`;
  const visible = (element: HTMLElement) => !element.closest("[inert], [hidden]");
  return Array.from(scope.querySelectorAll<HTMLElement>(selector)).find(visible)
    ?? Array.from(document.querySelectorAll<HTMLElement>(COMPOSER_TARGET_SELECTOR)).find(visible);
}

export const focusComposerCommand: AppCommand = {
  id: commandIds.composerFocus,
  title: "Focus composer",
  domain: "composer",
  keywords: ["message", "chat input", "type", "write"],
  allowInEditable: true,
  canRun: () => Boolean(composerTarget()),
  run: () => {
    composerTarget()?.focus();
  },
};
