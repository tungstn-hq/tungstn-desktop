/**
 * Join dialog — join a room or space by address.
 *
 * Mirrors the original client's GetOrCreateRoom dialog.
 * Input: room alias (#room:server) or room ID (!id:server).
 */

import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useSpaceStore } from "@/stores/space-store";
import { useRoomStore } from "@/stores/room-store";
import { useClientStore } from "@/stores/client-store";
import { Hash, Loader2, X } from "lucide-react";

interface JoinDialogProps {
  open: boolean;
  onClose: () => void;
}

export function JoinDialog({ open, onClose }: JoinDialogProps) {
  const { t } = useTranslation();
  const [address, setAddress] = useState("");
  const [isJoining, setIsJoining] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const joinByAddress = useSpaceStore((s) => s.joinByAddress);
  const fetchRooms = useRoomStore((s) => s.fetchRooms);
  const activeClientId = useClientStore((s) => s.activeClientId);

  if (!open) return null;

  const handleJoin = async () => {
    const trimmed = address.trim();
    if (!trimmed) return;

    setIsJoining(true);
    setError(null);

    try {
      await joinByAddress(trimmed, activeClientId);
      await fetchRooms(activeClientId);
      setAddress("");
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setIsJoining(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") handleJoin();
    if (e.key === "Escape") onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={onClose}
      />

      {/* Dialog */}
      <div className="relative max-h-[calc(100dvh-2rem)] w-full max-w-md overflow-y-auto rounded-2xl border border-border bg-card p-6 shadow-2xl wrap-anywhere">
        {/* Header */}
        <div className="mb-4 flex items-center justify-between gap-2">
          <h2 className="min-w-0 text-lg font-semibold text-foreground">
            {t("roomList.joinDialog.title", { defaultValue: "Join Room or Space" })}
          </h2>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label={t("common.actions.close", { defaultValue: "Close" })}
            className="shrink-0 text-muted-foreground"
          >
            <X className="h-5 w-5" />
          </Button>
        </div>

        {/* Body */}
        <div className="space-y-4">
          <div className="flex flex-col gap-2">
            <Label htmlFor="room-address">
              {t("roomList.fields.roomOrSpaceAddress", { defaultValue: "Room or Space Address" })}
            </Label>
            <div className="relative">
              <Hash className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                id="room-address"
                placeholder={t("roomList.placeholders.roomOrSpaceAddress", {
                  defaultValue: "#room:matrix.org or !roomId:server",
                })}
                value={address}
                onChange={(e) => {
                  setAddress(e.target.value);
                  setError(null);
                }}
                onKeyDown={handleKeyDown}
                className="pl-10"
                autoFocus
              />
            </div>
            <p className="text-xs text-muted-foreground">
              {t("roomList.joinDialog.description", {
                defaultValue: "Enter a room alias like #general:matrix.org or a room ID",
              })}
            </p>
          </div>

          {error && (
            <div className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </div>
          )}

          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" onClick={onClose} disabled={isJoining}>
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
            <Button onClick={handleJoin} disabled={isJoining || !address.trim()}>
              {isJoining ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {t("roomList.status.joining", { defaultValue: "Joining…" })}
                </>
              ) : (
                t("roomList.actions.join", { defaultValue: "Join" })
              )}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
