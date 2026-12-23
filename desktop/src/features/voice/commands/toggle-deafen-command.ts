import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import { useVoiceStore } from "../state/voice-store";
import { hasActiveVoiceSession } from "./shared";

export const toggleDeafenCommand: AppCommand = {
  id: commandIds.voiceToggleDeafen,
  title: "Toggle deafen",
  domain: "voice",
  keywords: ["headphones", "speakers", "audio", "sound"],
  canRun: hasActiveVoiceSession,
  run: async () => {
    const voice = useVoiceStore.getState();
    const state = voice.joinState;
    if (state.status !== "success") return;
    await voice.setDeafened(!state.data.isDeafened);
  },
};
