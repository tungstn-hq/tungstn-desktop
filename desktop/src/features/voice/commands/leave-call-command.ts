import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import { useVoiceStore } from "../state/voice-store";
import { hasActiveVoiceSession } from "./shared";

export const leaveCallCommand: AppCommand = {
  id: commandIds.voiceLeaveCall,
  title: "Leave voice call",
  domain: "voice",
  keywords: ["hang up", "disconnect", "end call"],
  canRun: hasActiveVoiceSession,
  run: async () => {
    await useVoiceStore.getState().leaveCall();
  },
};
