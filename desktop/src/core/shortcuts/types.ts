import type { CommandId } from "@/core/commands/ids";

export type ShortcutScope = "global" | "room" | "voice" | "composer" | "modal";

export interface ShortcutBinding {
  keys: string;
  command: CommandId;
  scope: ShortcutScope;
}

export interface ShortcutScopeState {
  activeRoomId: string | null;
  hasActiveVoiceSession: boolean;
  hasOpenModal: boolean;
  target: EventTarget | null;
}
