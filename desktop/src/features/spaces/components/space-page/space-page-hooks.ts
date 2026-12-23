import { useCallback, useEffect, useState } from "react";
import * as roomBridge from "@/core/bridge/rooms";
import type { Permissions, SpaceSummary } from "@/core/types";

type FetchByClient = (clientId?: string | null) => Promise<void>;
type SetActiveId = (id: string | null) => void;
type SpaceInviteAction = "accept" | "decline";

export function useSpaceInviteActions({
    activeSpace,
    fetchRooms,
    fetchSpaces,
    setActiveRoom,
    setActiveSpace,
}: {
    activeSpace: SpaceSummary | null;
    fetchRooms: FetchByClient;
    fetchSpaces: FetchByClient;
    setActiveRoom: SetActiveId;
    setActiveSpace: SetActiveId;
}) {
    const [spaceInviteAction, setSpaceInviteAction] = useState<SpaceInviteAction | null>(null);
    const [spaceInviteError, setSpaceInviteError] = useState<string | null>(null);

    const handleSpaceInviteAction = useCallback(
        async (action: SpaceInviteAction) => {
            if (!activeSpace || spaceInviteAction) return;

            setSpaceInviteAction(action);
            setSpaceInviteError(null);
            try {
                if (action === "accept") {
                    await roomBridge.acceptInvite(activeSpace.client_id, activeSpace.space_id);
                    await Promise.all([
                        fetchRooms(activeSpace.client_id),
                        fetchSpaces(activeSpace.client_id),
                    ]);
                } else {
                    await roomBridge.declineInvite(activeSpace.client_id, activeSpace.space_id, false);
                    setActiveRoom(null);
                    setActiveSpace(null);
                    await Promise.all([
                        fetchRooms(activeSpace.client_id),
                        fetchSpaces(activeSpace.client_id),
                    ]);
                }
            } catch (error) {
                setSpaceInviteError(error instanceof Error ? error.message : String(error));
            } finally {
                setSpaceInviteAction(null);
            }
        },
        [activeSpace, fetchRooms, fetchSpaces, setActiveRoom, setActiveSpace, spaceInviteAction],
    );

    return {
        handleSpaceInviteAction,
        spaceInviteAction,
        spaceInviteError,
    };
}

export function useSpacePermissions(
    activeSpace: SpaceSummary | null,
    isInvitedSpace: boolean,
): Permissions | null {
    const [spacePermissions, setSpacePermissions] = useState<Permissions | null>(null);

    useEffect(() => {
        if (!activeSpace || isInvitedSpace) {
            setSpacePermissions(null);
            return;
        }

        let cancelled = false;
        void roomBridge.getRoomPermissions(activeSpace.client_id, activeSpace.space_id)
            .then((next) => {
                if (!cancelled) setSpacePermissions(next);
            })
            .catch(() => {
                if (!cancelled) setSpacePermissions(null);
            });

        return () => {
            cancelled = true;
        };
    }, [activeSpace?.client_id, activeSpace?.space_id, isInvitedSpace]);

    return spacePermissions;
}
