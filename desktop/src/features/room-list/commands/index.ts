import type { AppCommand } from "@/core/commands/types";
import { markRoomAsReadCommand } from "./mark-room-as-read-command";
import { openNextUnreadRoomCommand } from "./open-next-unread-room-command";

export const roomListCommands: AppCommand[] = [
  markRoomAsReadCommand,
  openNextUnreadRoomCommand,
];
