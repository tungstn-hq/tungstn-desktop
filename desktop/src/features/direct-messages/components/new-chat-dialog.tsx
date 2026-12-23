import { useUserContextMenu } from "@/components/user-context-menu";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Avatar } from "@/components/ui/avatar";
import { profileCache } from "@/features/profile";
import type { UserProfile } from "@/generated/bindings";
import { useRoomStore } from "@/stores/room-store";
import { useClientStore } from "@/stores/client-store";
import { isValidMatrixUserId } from "./new-chat-dialog.model";
import { openOrCreateDirectMessage } from "../actions/open-direct-message";

interface NewChatDialogProps {
  open: boolean;
  onClose: () => void;
}

function matrixLocalpart(userId: string): string {
  return userId.slice(1, userId.indexOf(":")) || userId;
}

/** Shown when a valid Matrix ID is typed. */
function MatrixUserCard({
  clientId,
  userId,
  profile,
  isLoadingProfile,
  onClick,
}: {
  clientId: string | null;
  userId: string;
  profile: UserProfile | null;
  isLoadingProfile: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  const localpart = matrixLocalpart(userId);
  const displayName = profile?.display_name?.trim() || localpart;
  const onUserContextMenu = useUserContextMenu(clientId, userId, displayName);
  return (
    <Button
      type="button"
      onClick={onClick}
      variant="ghost"
      className="h-auto w-full justify-start gap-3 rounded-lg border border-primary/70 bg-primary/10 p-3 text-left transition-none hover:border-primary/80"
    >
      <Avatar
        userId={userId}
        src={profile?.avatar_url}
        alt={displayName}
        fallback={displayName}
        fallbackColor="var(--color-primary)"
        clientId={clientId}
        size="lg"
      />
      <div className="min-w-0 flex-1">
        <p onContextMenu={onUserContextMenu} className="truncate text-sm font-semibold text-foreground">{displayName}</p>
        <p className="truncate text-xs text-muted-foreground">{userId}</p>
      </div>
      <span className="shrink-0 text-xs font-medium text-primary">
        {isLoadingProfile
          ? t("directMessages.newChat.status.lookingUp", { defaultValue: "Looking up..." })
          : t("directMessages.newChat.actions.start", { defaultValue: "Start" })}
      </span>
    </Button>
  );
}

export function NewChatDialog({ open, onClose }: NewChatDialogProps) {
  const { t } = useTranslation();
  const setActiveRoom = useRoomStore((s) => s.setActiveRoom);
  const activeClientId = useClientStore((s) => s.activeClientId);

  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [isProfileLoading, setIsProfileLoading] = useState(false);

  // 400ms debounce on the query for Matrix ID detection
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query), 400);
    return () => clearTimeout(timer);
  }, [query]);

  const isMatrixId = isValidMatrixUserId(debouncedQuery);

  useEffect(() => {
    const clientId = activeClientId;
    if (!isMatrixId || !clientId) {
      setProfile(null);
      setIsProfileLoading(false);
      return;
    }

    let cancelled = false;
    setProfile(null);
    setIsProfileLoading(true);
    void profileCache
      .request(clientId, debouncedQuery, { explicit: true })
      .then((nextProfile) => {
        if (!cancelled) setProfile(nextProfile);
      })
      .catch(() => {
        if (!cancelled) setProfile(null);
      })
      .finally(() => {
        if (!cancelled) setIsProfileLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeClientId, debouncedQuery, isMatrixId]);

  function reset() {
    setQuery("");
    setDebouncedQuery("");
    setError(null);
    setIsSubmitting(false);
    setProfile(null);
    setIsProfileLoading(false);
  }

  function handleOpenChange(next: boolean) {
    if (!next) { reset(); onClose(); }
  }

  async function handleSubmit() {
    if (!isMatrixId) return;
    setError(null);
    setIsSubmitting(true);
    try {
      const clientId = activeClientId;
      if (!clientId) {
        throw new Error(t("directMessages.newChat.errors.noActiveSession", { defaultValue: "No active client session." }));
      }
      await openOrCreateDirectMessage({
        clientId,
        userId: debouncedQuery,
        navigateToRoom: setActiveRoom,
      });
      reset();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-lg select-none p-0">
        <DialogHeader className="mb-0 pb-0 pl-6 pr-12 pt-6">
          <DialogTitle className="text-2xl font-semibold">
            {t("directMessages.newChat.title", { defaultValue: "New chat" })}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {t("directMessages.newChat.description", {
              defaultValue: "Search existing direct messages or enter a Matrix ID to start a new chat.",
            })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 px-6 py-6">
          <div className="space-y-3">
            <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("directMessages.newChat.fields.recipient", { defaultValue: "Recipient" })}
            </div>
            <Input
              autoFocus
              className="select-text"
              placeholder={t("directMessages.newChat.placeholders.recipient", {
                defaultValue: "Search or enter @user:server.com",
              })}
              value={query}
              onChange={(e) => { setQuery(e.target.value); setError(null); }}
              onKeyDown={(e) => { if (e.key === "Enter" && isMatrixId) void handleSubmit(); }}
            />
          </div>

          {isMatrixId && (
            <div className="space-y-3">
              <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {t("directMessages.newChat.actions.startChat", { defaultValue: "Start chat" })}
              </div>
              <MatrixUserCard
                clientId={activeClientId}
                userId={debouncedQuery}
                profile={profile}
                isLoadingProfile={isProfileLoading}
                onClick={() => void handleSubmit()}
              />
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </div>
          )}
        </div>

        <DialogFooter variant="separated">
          <Button variant="ghost" onClick={() => handleOpenChange(false)} disabled={isSubmitting}>
            {t("common.actions.cancel", { defaultValue: "Cancel" })}
          </Button>
          <Button
            onClick={() => void handleSubmit()}
            disabled={!isMatrixId || isSubmitting}
            aria-busy={isSubmitting}
          >
            {isSubmitting
              ? t("directMessages.newChat.status.starting", { defaultValue: "Starting…" })
              : t("directMessages.newChat.actions.startChatButton", { defaultValue: "Start Chat" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
