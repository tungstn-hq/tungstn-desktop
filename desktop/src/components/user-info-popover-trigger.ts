import { createContext, useContext } from "react";
import type { MemberInfo } from "@/core/types";

export interface UserInfoPopoverOpenOptions {
  roomId?: string | null;
  kind?: "room" | "space";
  initialMember?: MemberInfo | null;
}

export interface UserInfoPopoverContextValue {
  open: (
    userId: string,
    clientId: string,
    anchorRect: DOMRect,
    roomIdOrOptions?: string | null | UserInfoPopoverOpenOptions,
  ) => void;
}

export const UserInfoPopoverContext = createContext<UserInfoPopoverContextValue | null>(null);

export function useUserInfoPopover(): UserInfoPopoverContextValue {
  const ctx = useContext(UserInfoPopoverContext);
  if (!ctx) {
    throw new Error("useUserInfoPopover must be used within UserInfoPopoverProvider");
  }
  return ctx;
}

export function useOptionalUserInfoPopover(): UserInfoPopoverContextValue | null {
  return useContext(UserInfoPopoverContext);
}
