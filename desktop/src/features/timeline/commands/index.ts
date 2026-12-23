import type { AppCommand } from "@/core/commands/types";
import { focusComposerCommand } from "./focus-composer-command";
import { searchMessagesCommand } from "./search-messages-command";

export const timelineCommands: AppCommand[] = [
  focusComposerCommand,
  searchMessagesCommand,
];
