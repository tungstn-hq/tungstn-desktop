import type { RoomAccessPreview } from "@/core/types";

export type SlashCommandParameterType = "free-text" | "mxid" | "room-address" | "number";
export type SlashCommandParameterAutocomplete = "room-members";
export type SlashCommandBehavior = "composer-mode" | "execute";
export type SlashCommandRequiredPermission = "can_kick" | "can_ban";

export interface SlashCommandParameterValidation {
  state: "valid" | "missing" | "incomplete" | "invalid";
  message: string | null;
}

export interface SlashCommandParameter {
  id: string;
  label: string;
  placeholder: string;
  type: SlashCommandParameterType;
  required: boolean;
  variadic: boolean;
  autocomplete: SlashCommandParameterAutocomplete | null;
  initialText: string;
  validate: (value: string) => SlashCommandParameterValidation;
}

export interface SlashCommandParameterDraft {
  definition: SlashCommandParameter;
  value: string;
  start: number;
  end: number;
  validation: SlashCommandParameterValidation;
}

export type ComposerIgnoredUserSlashCommand =
  | { kind: "ignore"; userId: string }
  | { kind: "unignore"; userId: string };

export type ComposerGifSlashCommand = { kind: "gif"; query: string };
export type ComposerJoinRoomSlashCommand = { kind: "join"; roomAddress: string };
export type ComposerLeaveRoomSlashCommand = { kind: "leave" };
export type ComposerKickUserSlashCommand = { kind: "kick"; userId: string; reason: string | null };
export type ComposerBanUserSlashCommand = { kind: "ban"; userId: string; reason: string | null };
export type ComposerMeSlashCommand = { kind: "me"; body: string };
export type ComposerSlashCommand =
  | ComposerIgnoredUserSlashCommand
  | ComposerGifSlashCommand
  | ComposerJoinRoomSlashCommand
  | ComposerLeaveRoomSlashCommand
  | ComposerKickUserSlashCommand
  | ComposerBanUserSlashCommand
  | ComposerMeSlashCommand;

export interface SlashCommandDraft {
  command: SlashCommand;
  commandStart: number;
  commandEnd: number;
  parameters: SlashCommandParameterDraft[];
  unexpectedText: string | null;
}

export type SlashCommandParseOutcome<TValue extends ComposerSlashCommand = ComposerSlashCommand> =
  | { ok: true; value: TValue }
  | { ok: false; message: string };

export interface SlashCommandExecutionContext {
  clientId: string;
  roomId: string;
  banRoomUser: (clientId: string, roomId: string, userId: string, reason?: string | null) => Promise<void>;
  confirmLeaveRoom: (clientId: string, roomId: string) => void;
  focusJoinedRoomOrSpace?: (preview: RoomAccessPreview, joinedRoomId: string) => Promise<boolean | void>;
  ignoreUser: (clientId: string, userId: string) => Promise<unknown>;
  joinRoomByAddress?: (address: string, clientId?: string | null) => Promise<string>;
  kickRoomUser: (clientId: string, roomId: string, userId: string, reason?: string | null) => Promise<void>;
  previewRoomByAddress?: (address: string, clientId?: string | null) => Promise<RoomAccessPreview>;
  sendEmoteMessage: (body: string) => Promise<void>;
  submitRoomJoin: (address: string) => SlashCommandExecutionResult | Promise<SlashCommandExecutionResult>;
  unignoreUser: (clientId: string, userId: string) => Promise<unknown>;
}

export interface SlashCommandExecutionResult {
  successMessage?: string;
  draftHandled?: boolean;
  cancelled?: boolean;
}

export interface SlashCommand<TValue extends ComposerSlashCommand = any> {
  id: string;
  name: string;
  description: string;
  behavior: SlashCommandBehavior;
  requiredPermission?: SlashCommandRequiredPermission;
  parameters: readonly SlashCommandParameter[];
  searchLabels: readonly string[];
  parse: (draft: SlashCommandDraft) => SlashCommandParseOutcome<TValue>;
  execute?: (
    context: SlashCommandExecutionContext,
    parsed: TValue,
  ) => Promise<SlashCommandExecutionResult>;
}

export interface SlashCommandRegistry {
  list: () => readonly SlashCommand[];
  get: (name: string) => SlashCommand | null;
}
