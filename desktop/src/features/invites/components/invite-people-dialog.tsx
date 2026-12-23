import { AlertCircle, Ban, Check, Loader2, UserPlus, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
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
import { inviteUser } from "@/core/bridge/rooms";
import { isValidMatrixUserId } from "@/features/direct-messages";
import { cn } from "@/lib/utils";
import { workspaceGeneration } from "@/stores/workspace-generation";

export interface InvitePeopleDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  clientId: string;
  roomId: string;
  targetLabel: string;
  variant?: "room" | "space";
  existingMemberIds?: ReadonlySet<string>;
  bannedUserIds?: ReadonlySet<string>;
  onInvited?: (invitedUserIds: string[]) => void | Promise<void>;
}

type InviteChipStatus = "valid" | "invalid" | "existing" | "banned";

interface ClassifiedInviteChip {
  userId: string;
  status: InviteChipStatus;
  error?: string;
}

const DELIMITER_TEST_RE = /[\s,;]/;
const DELIMITER_SPLIT_RE = /[\s,;]+/;

function tokenizeInviteInput(raw: string): string[] {
  return raw
    .split(DELIMITER_SPLIT_RE)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

function classifyInviteId(
  userId: string,
  existingMemberIds?: ReadonlySet<string>,
  bannedUserIds?: ReadonlySet<string>,
): InviteChipStatus {
  if (!isValidMatrixUserId(userId)) return "invalid";
  if (bannedUserIds?.has(userId)) return "banned";
  if (existingMemberIds?.has(userId)) return "existing";
  return "valid";
}

function appendUniqueTokens(current: readonly string[], additions: readonly string[]): string[] {
  const seen = new Set(current);
  const next = [...current];
  for (const token of additions) {
    if (token.length === 0 || seen.has(token)) continue;
    seen.add(token);
    next.push(token);
  }
  return next;
}

function chipSurfaceClassName(status: InviteChipStatus, hasError: boolean): string {
  if (hasError || status === "invalid") {
    return "border-destructive/50 bg-destructive/10 text-destructive";
  }
  if (status === "banned") {
    return "border-warning/50 bg-warning/15 text-foreground";
  }
  if (status === "existing") {
    return "border-border bg-muted/70 text-muted-foreground";
  }
  return "border-border bg-secondary/80 text-foreground";
}

export function InvitePeopleDialog({
  open,
  onOpenChange,
  clientId,
  roomId,
  targetLabel,
  variant = "room",
  existingMemberIds,
  bannedUserIds,
  onInvited,
}: InvitePeopleDialogProps) {
  const { t } = useTranslation();
  const inputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const openRef = useRef(open);
  const [chips, setChips] = useState<string[]>([]);
  const [inputValue, setInputValue] = useState("");
  const [chipErrors, setChipErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ current: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    openRef.current = open;
    if (!open) {
      setChips([]);
      setInputValue("");
      setChipErrors(new Map());
      setError(null);
      setBusy(false);
      setProgress(null);
    }
  }, [open]);

  const classifiedChips = useMemo<ClassifiedInviteChip[]>(
    () => chips.map((userId) => ({
      userId,
      status: classifyInviteId(userId, existingMemberIds, bannedUserIds),
      error: chipErrors.get(userId),
    })),
    [bannedUserIds, chipErrors, chips, existingMemberIds],
  );

  const pendingTokens = useMemo(() => tokenizeInviteInput(inputValue), [inputValue]);
  const combinedCandidateIds = useMemo(
    () => appendUniqueTokens(chips, pendingTokens),
    [chips, pendingTokens],
  );
  const combinedClassified = useMemo(
    () => combinedCandidateIds.map((userId) => ({
      userId,
      status: classifyInviteId(userId, existingMemberIds, bannedUserIds),
    })),
    [bannedUserIds, combinedCandidateIds, existingMemberIds],
  );

  const validCount = combinedClassified.filter((item) => item.status === "valid").length;
  const invalidCount = combinedClassified.filter((item) => item.status === "invalid").length;
  const skippedCount = combinedClassified.filter(
    (item) => item.status === "existing" || item.status === "banned",
  ).length;
  const canSubmit = !busy && validCount > 0 && invalidCount === 0;

  const commitTextAsChips = (raw: string) => {
    const tokens = tokenizeInviteInput(raw);
    if (tokens.length === 0) return;
    setChips((previous) => appendUniqueTokens(previous, tokens));
    setInputValue("");
    setError(null);
  };

  const removeChip = (userId: string) => {
    setChips((previous) => previous.filter((entry) => entry !== userId));
    setChipErrors((previous) => {
      if (!previous.has(userId)) return previous;
      const next = new Map(previous);
      next.delete(userId);
      return next;
    });
    setError(null);
    inputRef.current?.focus();
  };

  const handleInputChange = (nextValue: string) => {
    setError(null);
    if (!DELIMITER_TEST_RE.test(nextValue)) {
      setInputValue(nextValue);
      return;
    }

    const endsWithDelimiter = /[\s,;]$/.test(nextValue);
    const segments = nextValue.split(DELIMITER_SPLIT_RE);
    const trailing = endsWithDelimiter ? "" : (segments.pop() ?? "");
    const completed = segments.map((part) => part.trim()).filter((part) => part.length > 0);
    if (completed.length > 0) {
      setChips((previous) => appendUniqueTokens(previous, completed));
    }
    setInputValue(trailing);
  };

  const handlePaste = (event: React.ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData("text");
    if (!text) return;
    const tokens = tokenizeInviteInput(text);
    if (tokens.length > 1 || (tokens.length === 1 && DELIMITER_TEST_RE.test(text))) {
      event.preventDefault();
      const combined = inputValue.trim().length > 0
        ? [...tokenizeInviteInput(inputValue), ...tokens]
        : tokens;
      setChips((previous) => appendUniqueTokens(previous, combined));
      setInputValue("");
      setError(null);
    }
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (busy) return;
    if (event.key === "Backspace" && inputValue.length === 0 && chips.length > 0) {
      event.preventDefault();
      const last = chips[chips.length - 1];
      if (last) removeChip(last);
      return;
    }
    if (event.key === "," || event.key === ";") {
      if (inputValue.trim().length > 0) {
        event.preventDefault();
        commitTextAsChips(inputValue);
      }
      return;
    }
    if (event.key === "Tab" && inputValue.trim().length > 0) {
      event.preventDefault();
      commitTextAsChips(inputValue);
      return;
    }
    if (event.key === "Enter" && !event.metaKey && !event.ctrlKey && inputValue.trim().length > 0) {
      event.preventDefault();
      commitTextAsChips(inputValue);
    }
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;

    const allIds = appendUniqueTokens(chips, tokenizeInviteInput(inputValue));
    const classified = allIds.map((userId) => ({
      userId,
      status: classifyInviteId(userId, existingMemberIds, bannedUserIds),
    }));
    const hasInvalid = classified.some((item) => item.status === "invalid");
    const validIds = classified
      .filter((item) => item.status === "valid")
      .map((item) => item.userId);

    if (inputValue.trim().length > 0) {
      setChips(allIds);
      setInputValue("");
    }

    if (hasInvalid || validIds.length === 0) return;

    const startGeneration = workspaceGeneration();
    const isCancelled = () =>
      !mountedRef.current || !openRef.current || workspaceGeneration() !== startGeneration;

    setBusy(true);
    setError(null);
    setChipErrors(new Map());

    const succeeded: string[] = [];
    const failed = new Map<string, string>();

    try {
      // Send invites strictly sequentially to respect homeserver rate limits (M_LIMIT_EXCEEDED).
      for (let index = 0; index < validIds.length; index += 1) {
        if (isCancelled()) return;
        const userId = validIds[index]!;
        setProgress({ current: index + 1, total: validIds.length });
        try {
          await inviteUser(clientId, roomId, userId);
          succeeded.push(userId);
        } catch (err) {
          failed.set(userId, err instanceof Error ? err.message : String(err));
        }
      }

      if (isCancelled()) return;

      if (succeeded.length > 0) {
        if (succeeded.length === 1) {
          toast.success(
            t("invite.toast.invitedSingle", {
              defaultValue: "Invited {{userId}}",
              userId: succeeded[0],
            }),
          );
        } else {
          toast.success(
            t("invite.toast.invitedMultiple", {
              defaultValue: "Invited {{count}} people",
              count: succeeded.length,
            }),
          );
        }
        try {
          await onInvited?.(succeeded);
        } catch {
          // Invite succeeded on server; refresh errors are handled by caller state.
        }
      }

      if (isCancelled()) return;

      if (failed.size === 0) {
        onOpenChange(false);
        return;
      }

      const failedIds = Array.from(failed.keys());
      setChips(failedIds);
      setInputValue("");
      setChipErrors(failed);

      if (failed.size === 1 && succeeded.length === 0) {
        setError(failed.get(failedIds[0]!) ?? t("invite.errors.failed", { defaultValue: "Invite failed." }));
      } else if (succeeded.length > 0) {
        setError(
          t("invite.errors.partial", {
            defaultValue: "Invited {{succeeded}} of {{total}} people. {{failed}} could not be invited.",
            succeeded: succeeded.length,
            total: validIds.length,
            failed: failed.size,
          }),
        );
      } else {
        setError(
          t("invite.errors.allFailed", {
            defaultValue: "Could not invite {{count}} people. Review the errors below.",
            count: failed.size,
          }),
        );
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
        setProgress(null);
      }
    }
  };

  const title =
    variant === "space"
      ? t("invite.dialog.spaceTitle", {
          defaultValue: "Invite people to {{name}}",
          name: targetLabel,
        })
      : t("invite.dialog.roomTitle", {
          defaultValue: "Invite people to {{name}}",
          name: targetLabel,
        });

  const description =
    variant === "space"
      ? t("invite.dialog.spaceDescription", {
          defaultValue:
            "Inviting people lets them join this space and access rooms open to space members. Invite-only rooms still require separate invites.",
        })
      : t("invite.dialog.roomDescription", {
          defaultValue:
            "Enter one or more Matrix user IDs like @user:server.com. Press Enter, Tab, or comma to add multiple.",
        });

  function chipStatusLabel(chip: ClassifiedInviteChip): string | null {
    if (chip.error) return chip.error;
    if (chip.status === "invalid") {
      return t("invite.chip.invalid", { defaultValue: "Invalid Matrix ID" });
    }
    if (chip.status === "banned") {
      return t("invite.chip.banned", { defaultValue: "Banned — unban first" });
    }
    if (chip.status === "existing") {
      return variant === "space"
        ? t("invite.chip.alreadyInSpace", { defaultValue: "Already in space" })
        : t("invite.chip.alreadyInRoom", { defaultValue: "Already in room" });
    }
    return null;
  }

  let submitLabel: string;
  if (busy && progress && progress.total > 1) {
    submitLabel = t("invite.dialog.sendingProgress", {
      defaultValue: "Sending {{current}} of {{total}}…",
      current: progress.current,
      total: progress.total,
    });
  } else if (busy) {
    submitLabel = t("invite.dialog.sending", { defaultValue: "Sending invite…" });
  } else if (validCount > 1) {
    submitLabel = t("invite.dialog.submitMultiple", {
      defaultValue: "Send {{count}} invites",
      count: validCount,
    });
  } else {
    submitLabel = t("invite.dialog.submit", { defaultValue: "Send invite" });
  }

  const singlePendingPreview =
    pendingTokens.length === 1 && chips.length === 0
      ? classifyInviteId(pendingTokens[0]!, existingMemberIds, bannedUserIds)
      : null;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="invite-user-id">
              {t("invite.dialog.userIdsLabel", { defaultValue: "Matrix user IDs" })}
            </Label>
            <div
              className={cn(
                "flex min-h-10 flex-wrap items-center gap-1.5 rounded-md border border-input bg-transparent px-2.5 py-1.5 text-sm shadow-xs focus-within:ring-1 focus-within:ring-ring",
                busy && "opacity-60",
              )}
              onClick={() => inputRef.current?.focus()}
            >
              {classifiedChips.map((chip) => {
                const detail = chipStatusLabel(chip);
                const hasError = Boolean(chip.error);
                return (
                  <span
                    key={chip.userId}
                    data-slot="invite-chip"
                    data-status={hasError ? "error" : chip.status}
                    className={cn(
                      "inline-flex max-w-full items-center gap-1 rounded-md border px-2 py-0.5 text-xs",
                      chipSurfaceClassName(chip.status, hasError),
                    )}
                  >
                    {chip.status === "valid" && !hasError && (
                      <Check aria-hidden="true" className="size-3 shrink-0 text-success" />
                    )}
                    {(chip.status === "invalid" || hasError) && (
                      <AlertCircle aria-hidden="true" className="size-3 shrink-0 text-destructive" />
                    )}
                    {chip.status === "banned" && !hasError && (
                      <Ban aria-hidden="true" className="size-3 shrink-0 text-warning" />
                    )}
                    <span className="min-w-0 truncate font-medium">{chip.userId}</span>
                    {detail && (
                      <span className="shrink-0 text-[11px] opacity-85">· {detail}</span>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="inline"
                      disabled={busy}
                      aria-label={t("invite.chip.remove", {
                        defaultValue: "Remove {{userId}}",
                        userId: chip.userId,
                      })}
                      className="ml-0.5 size-4 rounded-xs p-0 text-current opacity-70 hover:bg-transparent hover:opacity-100"
                      onClick={(e) => {
                        e.stopPropagation();
                        removeChip(chip.userId);
                      }}
                    >
                      <X aria-hidden="true" className="size-3" />
                    </Button>
                  </span>
                );
              })}

              <input
                ref={inputRef}
                id="invite-user-id"
                type="text"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                placeholder={
                  chips.length === 0
                    ? "@alice:matrix.org"
                    : t("invite.dialog.addMorePlaceholder", { defaultValue: "Add another Matrix ID…" })
                }
                value={inputValue}
                onChange={(e) => handleInputChange(e.target.value)}
                onPaste={handlePaste}
                onKeyDown={handleKeyDown}
                disabled={busy}
                className="min-w-36 flex-1 bg-transparent py-0.5 text-sm outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
              />
            </div>

            {singlePendingPreview === "banned" && (
              <p className="text-xs text-warning">
                {t("invite.hint.banned", {
                  defaultValue: "This user is currently banned — unban them before inviting.",
                })}
              </p>
            )}
            {singlePendingPreview === "existing" && (
              <p className="text-xs text-muted-foreground">
                {variant === "space"
                  ? t("invite.hint.alreadyInSpace", { defaultValue: "This user is already in this space or invited." })
                  : t("invite.hint.alreadyInRoom", { defaultValue: "This user is already in this room or invited." })}
              </p>
            )}
            {invalidCount > 0 && chips.length > 0 && (
              <p className="text-xs text-destructive">
                {t("invite.hint.removeInvalid", {
                  defaultValue: "Remove or fix invalid Matrix IDs before sending invites.",
                })}
              </p>
            )}
            {invalidCount === 0 && skippedCount > 0 && validCount > 0 && (
              <p className="text-xs text-muted-foreground">
                {t("invite.hint.skippedNote", {
                  defaultValue_one: "{{count}} user will be skipped because they are already a member or banned.",
                  defaultValue_other: "{{count}} users will be skipped because they are already members or banned.",
                  count: skippedCount,
                })}
              </p>
            )}
          </div>

          {error && (
            <p className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive" role="alert">
              {error}
            </p>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              {t("common.actions.cancel", { defaultValue: "Cancel" })}
            </Button>
            <Button type="submit" disabled={!canSubmit}>
              {busy ? <Loader2 className="size-4 animate-spin" /> : <UserPlus className="size-4" />}
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
