import { useEffect, useId, useState } from "react";
import { AlertTriangle, Check, Copy, Loader2, Share2, Users } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { SharedSoundboardPackResult, SoundboardPack } from "@/core/types";
import { writeClipboardText } from "@/lib/clipboard";

export interface SoundboardSharePackDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pack: SoundboardPack | null;
  onShare: (
    packKey: string,
    inviteUserIds: string[],
  ) => Promise<SharedSoundboardPackResult>;
}

/** Parse comma-, space-, or newline-separated Matrix user IDs, trimming and deduplicating. */
export function parseShareInviteUserIds(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of raw.split(/[\s,;]+/)) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

/** Build a shareable `matrix.to` permalink for a Matrix room ID. */
export function soundboardRoomMatrixToUrl(roomId: string): string {
  return `https://matrix.to/#/${encodeURIComponent(roomId)}`;
}

export function SoundboardSharePackDialog({
  open,
  onOpenChange,
  pack,
  onShare,
}: SoundboardSharePackDialogProps) {
  const { t } = useTranslation();
  const invitesId = useId();
  const [inviteInput, setInviteInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SharedSoundboardPackResult | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    setInviteInput("");
    setSubmitting(false);
    setError(null);
    setResult(null);
    setCopied(false);
  }, [open, pack?.pack_key]);

  const packName =
    pack?.display_name?.trim()
    || pack?.pack_key
    || t("soundboard.packs.defaultName", { defaultValue: "Soundboard Pack" });

  const activeSharedRoomId = result?.room_id ?? pack?.shared_room_id ?? null;
  const shareLink = activeSharedRoomId
    ? soundboardRoomMatrixToUrl(activeSharedRoomId)
    : null;
  const copyButtonIcon = copied ? (
    <Check className="size-3.5" aria-hidden="true" />
  ) : (
    <Copy className="size-3.5" aria-hidden="true" />
  );
  const copyButtonLabel = copied
    ? t("soundboard.share.copied", { defaultValue: "Copied" })
    : t("soundboard.share.copyLink", { defaultValue: "Copy Link" });
  const resultSummaryText = result?.created_room
    ? t("soundboard.share.resultCreated", {
        defaultValue: "Shareable room created and pack published.",
      })
    : t("soundboard.share.resultSynced", {
        defaultValue: "Latest pack sounds synced to shareable room.",
      });
  const invitedUsersLine =
    result && result.invited_user_ids.length > 0 ? (
      <p className="text-muted-foreground wrap-anywhere">
        {t("soundboard.share.invitedUsers", {
          defaultValue: "Invited: {{users}}",
          users: result.invited_user_ids.join(", "),
        })}
      </p>
    ) : null;
  const failedInvitesAlert =
    result && result.failed_invites.length > 0 ? (
      <div
        role="alert"
        className="space-y-1 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-amber-700 dark:text-amber-300"
      >
        <div className="flex items-center gap-1.5 font-medium">
          <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {t("soundboard.share.failedInvitesHeading", {
              defaultValue: "Some invites could not be sent:",
            })}
          </span>
        </div>
        <ul className="list-disc space-y-0.5 pl-4">
          {result.failed_invites.map((failure) => (
            <li key={failure.user_id} className="wrap-anywhere">
              <span className="font-mono">{failure.user_id}</span>:{" "}
              {failure.message}
            </li>
          ))}
        </ul>
      </div>
    ) : null;

  const handleCopyLink = async (link: string) => {
    try {
      await writeClipboardText(link);
      setCopied(true);
      toast.success(
        t("soundboard.share.linkCopied", {
          defaultValue: "Copied soundboard pack link to clipboard.",
        }),
      );
      setTimeout(() => setCopied(false), 2000);
    } catch (copyError) {
      toast.error(
        copyError instanceof Error
          ? copyError.message
          : t("soundboard.share.copyFailed", {
              defaultValue: "Could not copy link to clipboard.",
            }),
      );
    }
  };

  const handleSubmit = async () => {
    if (!pack) return;
    setError(null);
    const inviteUserIds = parseShareInviteUserIds(inviteInput);
    setSubmitting(true);
    try {
      const shareResult = await onShare(pack.pack_key, inviteUserIds);
      setResult(shareResult);
      setInviteInput("");
      if (shareResult.failed_invites.length === 0) {
        toast.success(
          shareResult.created_room
            ? t("soundboard.share.createdToast", {
                defaultValue: "Created a shareable room for {{name}}.",
                name: packName,
              })
            : t("soundboard.share.syncedToast", {
                defaultValue: "Synced updates to the shareable room for {{name}}.",
                name: packName,
              }),
        );
      }
    } catch (shareError) {
      setError(
        shareError instanceof Error ? shareError.message : String(shareError),
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex min-w-0 items-center gap-2">
            <Share2 className="size-4 shrink-0 text-primary" aria-hidden="true" />
            <span className="min-w-0 wrap-anywhere">
              {t("soundboard.share.title", {
                defaultValue: "Share {{name}}",
                name: packName,
              })}
            </span>
          </DialogTitle>
          <DialogDescription>
            {pack?.shared_room_id
              ? t("soundboard.share.existingDescription", {
                  defaultValue:
                    "Updates will sync to this pack's dedicated shareable room. Your private personal vault room is never shared.",
                })
              : t("soundboard.share.newDescription", {
                  defaultValue:
                    "Creates a dedicated private, read-only Matrix room containing a copy of this pack so friends can join and subscribe without accessing your private vault.",
                })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive wrap-anywhere"
            >
              {error}
            </div>
          ) : null}

          {shareLink ? (
            <div
              data-slot="soundboard-share-link-box"
              className="space-y-1.5 rounded-lg border border-border/70 bg-muted/30 p-3"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">
                  {t("soundboard.share.shareableLinkLabel", {
                    defaultValue: "Shareable room link",
                  })}
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    void handleCopyLink(shareLink);
                  }}
                >
                  {copyButtonIcon}
                  {copyButtonLabel}
                </Button>
              </div>
              <p className="break-all font-mono text-[11px] text-muted-foreground">
                {shareLink}
              </p>
            </div>
          ) : null}

          <div className="flex flex-col gap-2">
            <Label htmlFor={invitesId} className="flex items-center gap-1.5">
              <Users className="size-3.5 text-muted-foreground" aria-hidden="true" />
              {t("soundboard.share.invitesLabel", {
                defaultValue: "Invite friends by Matrix ID (optional)",
              })}
            </Label>
            <Textarea
              id={invitesId}
              rows={3}
              value={inviteInput}
              disabled={submitting}
              placeholder={t("soundboard.share.invitesPlaceholder", {
                defaultValue: "@alice:example.org, @bob:example.org",
              })}
              onChange={(event) => setInviteInput(event.currentTarget.value)}
            />
            <p className="text-xs text-muted-foreground">
              {t("soundboard.share.invitesHint", {
                defaultValue:
                  "Separate multiple user IDs with commas, spaces, or new lines. Leave blank to just create or sync the shareable room and copy its link.",
              })}
            </p>
          </div>

          {result ? (
            <div
              data-slot="soundboard-share-result"
              className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3 text-xs"
            >
              <p className="font-medium text-foreground">{resultSummaryText}</p>
              {invitedUsersLine}
              {failedInvitesAlert}
            </div>
          ) : null}
        </div>

        <DialogFooter className="mt-4">
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={() => onOpenChange(false)}
          >
            {result
              ? t("common.actions.done", { defaultValue: "Done" })
              : t("common.actions.cancel", { defaultValue: "Cancel" })}
          </Button>
          <Button
            type="button"
            disabled={submitting || !pack}
            onClick={() => {
              void handleSubmit();
            }}
          >
            {submitting ? (
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <Share2 className="size-4" aria-hidden="true" />
            )}
            {pack?.shared_room_id || result
              ? t("soundboard.share.syncAndShareAction", {
                  defaultValue: "Sync & Share",
                })
              : t("soundboard.share.createAndShareAction", {
                  defaultValue: "Share Pack",
                })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
