import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import { useVoiceStore } from "../state/voice-store";
import { hasActiveVoiceSession } from "./shared";

export const toggleMuteCommand: AppCommand = {
  id: commandIds.voiceToggleMute,
  title: "Toggle mute",
  domain: "voice",
  keywords: ["microphone", "mic", "audio", "silence"],
  canRun: hasActiveVoiceSession,
  run: async () => {
    const voice = useVoiceStore.getState();
    const state = voice.joinState;
    if (state.status !== "success") return;
    await voice.setMuted(!state.data.isMuted);
  },
};
