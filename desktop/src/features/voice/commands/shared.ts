import { useVoiceStore } from "../state/voice-store";

export function hasActiveVoiceSession(): boolean {
  return useVoiceStore.getState().joinState.status === "success";
}
