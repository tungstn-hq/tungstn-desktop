import { useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { UserMenuRoomContext } from "@/components/user-context-menu";
import {
  UserInfoPopoverContext,
  useOptionalUserInfoPopover,
  useUserInfoPopover,
  type UserInfoPopoverContextValue,
  type UserInfoPopoverOpenOptions,
} from "@/components/user-info-popover-trigger";
import type { MemberInfo } from "@/core/types";
import { UserInfoPopover } from "./user-info-popover";

interface PopoverTarget {
  userId: string;
  clientId: string;
  roomId: string | null;
  kind: "room" | "space";
  initialMember: MemberInfo | null;
  anchorRect: DOMRect;
}

export { useOptionalUserInfoPopover, useUserInfoPopover };
export type { UserInfoPopoverContextValue, UserInfoPopoverOpenOptions };

export function UserInfoPopoverProvider({
  children,
}: {
  children: ReactNode;
}) {
  const [target, setTarget] = useState<PopoverTarget | null>(null);
  const defaultRoomId = useContext(UserMenuRoomContext);

  const open = useCallback((
    userId: string,
    clientId: string,
    anchorRect: DOMRect,
    roomIdOrOptions?: string | null | UserInfoPopoverOpenOptions,
  ) => {
    let roomId: string | null = defaultRoomId;
    let kind: "room" | "space" = "room";
    let initialMember: MemberInfo | null = null;

    if (typeof roomIdOrOptions === "string" || roomIdOrOptions === null) {
      roomId = roomIdOrOptions;
    } else if (roomIdOrOptions !== undefined) {
      roomId = roomIdOrOptions.roomId !== undefined ? roomIdOrOptions.roomId : defaultRoomId;
      kind = roomIdOrOptions.kind ?? "room";
      initialMember = roomIdOrOptions.initialMember ?? null;
    }

    setTarget({ userId, clientId, anchorRect, roomId, kind, initialMember });
  }, [defaultRoomId]);

  const close = useCallback(() => setTarget(null), []);
  const contextValue = useMemo<UserInfoPopoverContextValue>(() => ({ open }), [open]);

  return (
    <UserInfoPopoverContext.Provider value={contextValue}>
      {children}
      {target && (
        <UserMenuRoomContext.Provider value={target.roomId}>
          <UserInfoPopover
            key={JSON.stringify([target.clientId, target.kind, target.roomId, target.userId])}
            userId={target.userId}
            clientId={target.clientId}
            kind={target.kind}
            initialMember={target.initialMember}
            anchorRect={target.anchorRect}
            onClose={close}
          />
        </UserMenuRoomContext.Provider>
      )}
    </UserInfoPopoverContext.Provider>
  );
}
