import { commandIds } from "@/core/commands/ids";
import type { AppCommand } from "@/core/commands/types";
import { useVoiceStore } from "../state/voice-store";
import { hasActiveVoiceSession } from "./shared";

export const pushToTalkCommand: AppCommand = {
  id: commandIds.voicePushToTalk,
  title: "Push to talk",
  domain: "voice",
  keywords: ["PTT", "microphone", "mic", "speak"],
  shortcutBehavior: "hold",
  canRun: hasActiveVoiceSession,
  run: async (ctx) => {
    await useVoiceStore
      .getState()
      .setPushToTalkActive(ctx.phase !== "released");
  },
};
