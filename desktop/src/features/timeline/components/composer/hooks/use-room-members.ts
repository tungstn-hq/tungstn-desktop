import { useCallback, useEffect, useRef, useState } from "react";
import type { MemberInfo } from "@/core/types";
import * as roomBridge from "@/core/bridge/rooms";

type LazyRoomMembersStatus = "idle" | "loading" | "loaded" | "error";

export interface LazyRoomMembers {
  members: MemberInfo[];
  isLoading: boolean;
  loadMembers: () => Promise<MemberInfo[]>;
}

function sortMembers(list: readonly MemberInfo[]): MemberInfo[] {
  return [...list].sort((a, b) => {
    const na = (a.display_name ?? a.user_id).toLowerCase();
    const nb = (b.display_name ?? b.user_id).toLowerCase();
    return na.localeCompare(nb);
  });
}

export function useLazyRoomMembers(clientId: string, roomId: string): LazyRoomMembers {
  const [members, setMembers] = useState<MemberInfo[]>([]);
  const [status, setStatus] = useState<LazyRoomMembersStatus>("idle");
  const membersRef = useRef<MemberInfo[]>([]);
  const statusRef = useRef<LazyRoomMembersStatus>("idle");
  const requestRef = useRef<Promise<MemberInfo[]> | null>(null);
  const roomKeyRef = useRef("");
  const mountedRef = useRef(false);

  const reset = useCallback((nextRoomKey: string) => {
    roomKeyRef.current = nextRoomKey;
    membersRef.current = [];
    statusRef.current = "idle";
    requestRef.current = null;
    if (mountedRef.current) {
      setMembers([]);
      setStatus("idle");
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    reset(`${clientId}\u0000${roomId}`);

    return () => {
      mountedRef.current = false;
      requestRef.current = null;
    };
  }, [clientId, reset, roomId]);

  const loadMembers = useCallback(async () => {
    const roomKey = `${clientId}\u0000${roomId}`;
    if (roomKeyRef.current !== roomKey) reset(roomKey);

    if (!clientId) return [];
    if (statusRef.current === "loaded") return membersRef.current;
    if (requestRef.current) return requestRef.current;

    statusRef.current = "loading";
    if (mountedRef.current) setStatus("loading");

    const request = roomBridge
      .getRoomMembers(clientId, roomId)
      .then((list) => {
        if (roomKeyRef.current !== roomKey) return [];
        const sorted = sortMembers(list);
        membersRef.current = sorted;
        statusRef.current = "loaded";
        requestRef.current = null;
        if (mountedRef.current) {
          setMembers(sorted);
          setStatus("loaded");
        }
        return sorted;
      })
      .catch(() => {
        if (roomKeyRef.current !== roomKey) return [];
        membersRef.current = [];
        statusRef.current = "error";
        requestRef.current = null;
        if (mountedRef.current) {
          setMembers([]);
          setStatus("error");
        }
        return [];
      });

    requestRef.current = request;
    return request;
  }, [clientId, reset, roomId]);

  return {
    members,
    isLoading: status === "loading",
    loadMembers,
  };
}

export function useRoomMembers(clientId: string, roomId: string): MemberInfo[] {
  const { members, loadMembers } = useLazyRoomMembers(clientId, roomId);

  useEffect(() => {
    void loadMembers();
  }, [loadMembers]);

  return members;
}
