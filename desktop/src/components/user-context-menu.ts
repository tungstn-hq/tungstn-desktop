import { createContext, useContext, type MouseEvent } from "react";

export type VoiceCaptureAudioSourceKind = "screen_share" | "camera" | "both";

export interface RemoteCaptureAudioMenuContext {
  available: boolean;
  muted: boolean;
  volumePercent: number;
  sourceKind?: VoiceCaptureAudioSourceKind | null;
  setMuted: (muted: boolean) => void;
  setVolumePercent: (volumePercent: number) => void;
}

export type VoiceParticipantMenuContext =
  | {
      kind: "self";
      available: boolean;
      disabled?: boolean;
      muted: boolean;
      deafened: boolean;
      setMuted: (muted: boolean) => void;
      setDeafened: (deafened: boolean) => void;
    }
  | {
      kind: "remote";
      available: boolean;
      disabled?: boolean;
      muted: boolean;
      volumePercent: number;
      setMuted: (muted: boolean) => void;
      setVolumePercent: (volumePercent: number) => void;
      soundboardMuted?: boolean;
      onSetSoundboardMuted?: (muted: boolean) => void;
      captureAudio?: RemoteCaptureAudioMenuContext;
    };

export interface UserMenuIdentity {
  clientId: string;
  userId: string;
  displayName: string;
  roomId?: string | null;
}

type OpenUserContextMenu = (event: MouseEvent<HTMLElement>, identity: UserMenuIdentity) => void;

export const UserMenuRoomContext = createContext<string | null>(null);
export const UserContextMenuContext = createContext<OpenUserContextMenu | null>(null);

export function useUserContextMenu(
  clientId: string | null | undefined,
  userId: string | null | undefined,
  displayName: string,
  roomId?: string,
) {
  const open = useContext(UserContextMenuContext);
  const room = useContext(UserMenuRoomContext);
  if (!open || !clientId || !userId) return undefined;
  return (event: MouseEvent<HTMLElement>) =>
    open(event, { clientId, userId, displayName, roomId: roomId ?? room });
}
