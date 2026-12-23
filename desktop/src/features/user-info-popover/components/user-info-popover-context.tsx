import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { UserMenuRoomContext } from "@/components/user-context-menu";
import { UserInfoPopover } from "./user-info-popover";

// ── Types ──────────────────────────────────────────────────────────────────

interface PopoverTarget {
  userId: string;
  clientId: string;
  roomId: string | null;
  anchorRect: DOMRect;
}

interface UserInfoPopoverContextValue {
  open: (userId: string, clientId: string, anchorRect: DOMRect, roomId?: string | null) => void;
}

// ── Context ────────────────────────────────────────────────────────────────

const UserInfoPopoverContext = createContext<UserInfoPopoverContextValue | null>(null);

export function useUserInfoPopover(): UserInfoPopoverContextValue {
  const ctx = useContext(UserInfoPopoverContext);
  if (!ctx) throw new Error("useUserInfoPopover must be used within UserInfoPopoverProvider");
  return ctx;
}

// ── Provider ───────────────────────────────────────────────────────────────
//
// Mount once at the chat-view level. All triggers (mention badges, sender
// avatars, member sidebar rows) call `open()` from this context — guaranteeing
// only one popover instance exists at a time.

export function UserInfoPopoverProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [target, setTarget] = useState<PopoverTarget | null>(null);
  const defaultRoomId = useContext(UserMenuRoomContext);

  const open = useCallback((userId: string, clientId: string, anchorRect: DOMRect, roomId = defaultRoomId) => {
    setTarget({ userId, clientId, anchorRect, roomId });
  }, [defaultRoomId]);

  const close = useCallback(() => setTarget(null), []);
  const contextValue = useMemo<UserInfoPopoverContextValue>(() => ({ open }), [open]);

  return (
    <UserInfoPopoverContext.Provider value={contextValue}>
      {children}
      {target && (
        <UserMenuRoomContext.Provider value={target.roomId}>
          <UserInfoPopover
            key={JSON.stringify([target.clientId, target.roomId, target.userId])}
            userId={target.userId}
            clientId={target.clientId}
            anchorRect={target.anchorRect}
            onClose={close}
          />
        </UserMenuRoomContext.Provider>
      )}
    </UserInfoPopoverContext.Provider>
  );
}
