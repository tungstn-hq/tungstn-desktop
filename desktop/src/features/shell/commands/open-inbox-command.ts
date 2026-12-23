import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import { useNavigationStore } from "@/features/navigation";
import { hasSettingsOverlay, useShellStore } from "../state/shell-store";

export const openInboxCommand: AppCommand = {
  id: commandIds.inboxOpen,
  title: "Open Inbox",
  domain: "room",
  keywords: ["inbox", "mentions", "unread", "messages", "home", "notifications"],
  run: () => {
    const shell = useShellStore.getState();
    if (hasSettingsOverlay(shell)) {
      shell.closeSettings();
    }
    useNavigationStore.getState().showInbox();
  },
};
