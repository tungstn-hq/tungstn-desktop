import { ImagePlay, Loader2, SendHorizontal, SmilePlus } from "lucide-react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

export interface ComposerPrimaryAction {
  label: string;
  ariaLabel?: string;
  tone: "primary" | "warning" | "muted";
  disabled?: boolean;
}

interface ComposerActionButtonsProps {
  isAutocompleteEmoji: boolean;
  emojiPickerOpen: boolean;
  gifPickerOpen: boolean;
  emojiPickerId: string;
  gifPickerId: string;
  canSend: boolean;
  isSending: boolean;
  readOnly?: boolean;
  gifSendDisabled?: boolean;
  sendLabel?: string;
  hideMediaPickers?: boolean;
  primaryAction?: ComposerPrimaryAction | null;
  showGifPickerButton: boolean;
  emojiPickerButtonRef: RefObject<HTMLButtonElement | null>;
  gifPickerButtonRef: RefObject<HTMLButtonElement | null>;
  onToggleGifPicker: () => void;
  onToggleEmojiPicker: () => void;
  onSend: () => void;
}

const PRIMARY_ACTION_TONE_CLASS_NAMES: Record<ComposerPrimaryAction["tone"], string> = {
  primary: "",
  warning: "border border-warning/50 bg-warning/15 text-foreground shadow-none hover:bg-warning/25",
  muted: "border border-border/70 bg-muted text-muted-foreground shadow-none hover:bg-muted",
};

export function ComposerActionButtons({
  isAutocompleteEmoji,
  emojiPickerOpen,
  gifPickerOpen,
  emojiPickerId,
  gifPickerId,
  canSend,
  isSending,
  readOnly,
  gifSendDisabled,
  sendLabel,
  hideMediaPickers = false,
  primaryAction = null,
  showGifPickerButton,
  emojiPickerButtonRef,
  gifPickerButtonRef,
  onToggleGifPicker,
  onToggleEmojiPicker,
  onSend,
}: ComposerActionButtonsProps) {
  const { t } = useTranslation();

  return (
    <div
      className={cn(
        "absolute right-2 z-10 flex items-center gap-0.5",
        primaryAction ? "top-1/2 -translate-y-1/2" : "top-2.5",
      )}
    >
      {!hideMediaPickers && showGifPickerButton && (
        <SimpleTooltip content={t("timeline.composer.actions.gifPicker", { defaultValue: "GIF picker" })}>
          <Button
            ref={gifPickerButtonRef}
            type="button"
            variant="ghost"
            size="icon-md"
            disabled={readOnly || gifSendDisabled}
            onClick={onToggleGifPicker}
            aria-expanded={gifPickerOpen}
            aria-controls={gifPickerOpen ? gifPickerId : undefined}
            className="text-muted-foreground"
            aria-label={t("timeline.composer.actions.gifPicker", { defaultValue: "GIF picker" })}
          >
            <ImagePlay className="size-5" aria-hidden="true" />
          </Button>
        </SimpleTooltip>
      )}
      {!hideMediaPickers && (
        <SimpleTooltip content={t("timeline.composer.actions.emojiPicker", { defaultValue: "Emoji picker" })}>
          <Button
            ref={emojiPickerButtonRef}
            type="button"
            variant="ghost"
            size="icon-md"
            disabled={readOnly}
            onClick={onToggleEmojiPicker}
            aria-expanded={emojiPickerOpen}
            aria-controls={emojiPickerOpen ? emojiPickerId : undefined}
            className={isAutocompleteEmoji ? "bg-accent text-foreground" : "text-muted-foreground"}
            aria-label={t("timeline.composer.actions.emojiPicker", { defaultValue: "Emoji picker" })}
          >
            <SmilePlus className="size-5" aria-hidden="true" />
          </Button>
        </SimpleTooltip>
      )}
      {!hideMediaPickers && <div className="pointer-events-none h-6 w-px bg-border" />}
      {primaryAction ? (
        <ComposerPrimaryActionPill
          action={primaryAction}
          canSend={canSend}
          isSending={isSending}
          onSend={onSend}
        />
      ) : (
        <ComposerSendButton canSend={canSend} isSending={isSending} onSend={onSend} sendLabel={sendLabel} />
      )}
    </div>
  );
}

function ComposerPrimaryActionPill({
  action,
  canSend,
  isSending,
  onSend,
}: {
  action: ComposerPrimaryAction;
  canSend: boolean;
  isSending: boolean;
  onSend: () => void;
}) {
  const isDisabled = Boolean(action.disabled) || !canSend || isSending;
  const variant = action.tone === "primary" ? "default" : "secondary";

  return (
    <Button
      type="button"
      variant={variant}
      size="xs"
      onClick={onSend}
      disabled={isDisabled}
      aria-label={action.ariaLabel ?? action.label}
      aria-busy={isSending || undefined}
      data-composer-join-action="true"
      data-composer-join-action-tone={action.tone}
      className={cn(
        "h-7 rounded-md px-3 text-xs font-semibold",
        PRIMARY_ACTION_TONE_CLASS_NAMES[action.tone],
      )}
    >
      {action.label}
    </Button>
  );
}

export function ComposerSendButton({ canSend, isSending, onSend, sendLabel }: Pick<ComposerActionButtonsProps, "canSend" | "isSending" | "onSend" | "sendLabel">) {
  const { t } = useTranslation();
  const label = isSending ? t("timeline.composer.actions.sending", { defaultValue: "Sending" })
    : sendLabel ?? t("timeline.composer.actions.send", { defaultValue: "Send" });
  return (
    <SimpleTooltip content={label}>
      <Button
        type="button"
        variant="ghost"
        size="icon-md"
        onClick={onSend}
        disabled={!canSend || isSending}
        className="text-muted-foreground"
        aria-label={label}
        aria-busy={isSending || undefined}
        data-composer-send-pending={isSending ? "true" : undefined}
      >
        {isSending ? (
          <Loader2 className="size-5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        ) : (
          <SendHorizontal className="size-5" aria-hidden="true" fill="currentColor" strokeWidth={1.8} />
        )}
      </Button>
    </SimpleTooltip>
  );
}
