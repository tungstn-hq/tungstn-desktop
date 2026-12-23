import type { AppCommand } from "@/core/commands/types";
import { leaveCallCommand } from "./leave-call-command";
import { pushToTalkCommand } from "./push-to-talk-command";
import { toggleDeafenCommand } from "./toggle-deafen-command";
import { toggleMuteCommand } from "./toggle-mute-command";

export const voiceCommands: AppCommand[] = [
  toggleMuteCommand,
  toggleDeafenCommand,
  leaveCallCommand,
  pushToTalkCommand,
];
