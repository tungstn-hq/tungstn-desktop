import type { AppCommand } from "@/core/commands/types";
import { openNextUnreadRoomCommand } from "./open-next-unread-room-command";

export const roomListCommands: AppCommand[] = [
  openNextUnreadRoomCommand,
];
