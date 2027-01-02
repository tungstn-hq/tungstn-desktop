import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import {
  UserContextMenuContext,
  type UserMenuIdentity,
  type VoiceParticipantMenuContext,
} from "@/components/user-context-menu";
import { getMyProfile } from "@/core/bridge/profile";
import { useRoomPermissions } from "@/features/permissions";
import { userIdFromClientId } from "@/shared/user-presentation";
import { useClientStore } from "@/stores/client-store";
import { useRoomPowerLevelTags } from "../hooks/use-room-power-level-tags";
import {
  actorFromPowerLevels,
  assignableTags,
  canActorManageTarget,
  memberEffectivePowerLevel,
} from "../model/power-level-tags";
import type { ParticipantRoleChangeContext } from "./participant-context-actions";
import { ParticipantMenuContents } from "./participant-context-menu";

export type UserContextMenuVoiceHook = (params: {
  clientId: string;
  userId: string;
  roomId?: string | null;
  ownUserId: string | null;
  enabled: boolean;
}) => VoiceParticipantMenuContext | undefined;

const useNoVoiceContext: UserContextMenuVoiceHook = () => undefined;

function UserMenuContents({
  identity,
  open,
  useVoiceContext,
}: {
  identity: UserMenuIdentity;
  open: boolean;
  useVoiceContext: UserContextMenuVoiceHook;
}) {
  const { clientId, userId, displayName, roomId } = identity;
  const profileId = useClientStore((s) => s.activeClientId === clientId ? s.myProfile?.user_id : null);
  const [fetchedOwnId, setFetchedOwnId] = useState<string | null>(null);
  const ownUserId = profileId ?? fetchedOwnId ?? userIdFromClientId(clientId);
  useEffect(() => {
    if (!open || profileId || fetchedOwnId) return;
    let current = true;
    void getMyProfile(clientId).then((profile) => {
      if (current) setFetchedOwnId(profile.user_id);
    }).catch(() => {});
    return () => { current = false; };
  }, [clientId, profileId, fetchedOwnId, open]);

  const voice = useVoiceContext({
    clientId,
    userId,
    roomId,
    ownUserId,
    enabled: open,
  });

  const permissions = useRoomPermissions(clientId, roomId, {
    enabled: open && Boolean(ownUserId && ownUserId !== userId),
  });
  const canChangeRole = permissions.status === "ready" && permissions.value.can_change_roles;
  const { ctx, members, powerLevels } = useRoomPowerLevelTags(clientId, roomId, {
    enabled: open && canChangeRole && Boolean(roomId),
    includeMembers: true,
  });

  const roleChange = useMemo<ParticipantRoleChangeContext | undefined>(() => {
    if (!canChangeRole || !roomId || !powerLevels) return undefined;
    const member = members.find((entry) => entry.user_id === userId);
    if (!member) return undefined;
    const actor = actorFromPowerLevels(powerLevels);
    const target = memberEffectivePowerLevel(member, powerLevels);
    if (target.level === null || !canActorManageTarget({ userId, ...target }, actor)) {
      return undefined;
    }
    const options = assignableTags(ctx, actor, target.level);
    if (options.length === 0) return undefined;
    return {
      roomId,
      currentLevel: target.level,
      actorLevel: actor.level,
      actorIsCreator: actor.isCreator,
      options,
    };
  }, [canChangeRole, ctx, members, powerLevels, roomId, userId]);

  return (
    <ParticipantMenuContents
      target={{
        clientId,
        userId,
        displayName,
        ownUserId,
        roleChange,
      }}
      voice={voice}
    />
  );
}

export function UserContextMenuProvider({
  children,
  useVoiceContext = useNoVoiceContext,
}: {
  children: ReactNode;
  useVoiceContext?: UserContextMenuVoiceHook;
}) {
  const trigger = useRef<HTMLSpanElement>(null);
  const [identity, setIdentity] = useState<UserMenuIdentity | null>(null);
  const [open, setOpen] = useState(false);
  const activeClientId = useClientStore((s) => s.activeClientId);
  useEffect(() => {
    setIdentity(null);
    setOpen(false);
  }, [activeClientId]);
  const show = useCallback((event: ReactMouseEvent<HTMLElement>, target: UserMenuIdentity) => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    setIdentity(target);
    // Anchor one Radix menu at the gesture, including for identities inside portals.
    trigger.current?.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, clientX: event.clientX, clientY: event.clientY,
    }));
  }, []);

  return (
    <UserContextMenuContext.Provider value={show}>
      {children}
      <ContextMenu key={activeClientId} onOpenChange={setOpen}>
        <ContextMenuTrigger ref={trigger} className="hidden" aria-hidden="true" />
        {identity && (
          <UserMenuContents
            key={JSON.stringify([identity.clientId, identity.roomId, identity.userId])}
            identity={identity}
            open={open}
            useVoiceContext={useVoiceContext}
          />
        )}
      </ContextMenu>
    </UserContextMenuContext.Provider>
  );
}
