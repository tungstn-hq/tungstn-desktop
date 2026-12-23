import { ImagePlay, Loader2, SendHorizontal, SmilePlus } from "lucide-react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";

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
  showGifPickerButton: boolean;
  emojiPickerButtonRef: RefObject<HTMLButtonElement | null>;
  gifPickerButtonRef: RefObject<HTMLButtonElement | null>;
  onToggleGifPicker: () => void;
  onToggleEmojiPicker: () => void;
  onSend: () => void;
}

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
  showGifPickerButton,
  emojiPickerButtonRef,
  gifPickerButtonRef,
  onToggleGifPicker,
  onToggleEmojiPicker,
  onSend,
}: ComposerActionButtonsProps) {
  const { t } = useTranslation();

  return (
    <div className="absolute top-2.5 right-2 z-10 flex items-center gap-0.5">
      {showGifPickerButton && (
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
      <div className="pointer-events-none h-6 w-px bg-border" />
      <ComposerSendButton canSend={canSend} isSending={isSending} onSend={onSend} sendLabel={sendLabel} />
    </div>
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
          <Loader2 className="size-5 animate-spin" aria-hidden="true" />
        ) : (
          <SendHorizontal className="size-5" aria-hidden="true" fill="currentColor" strokeWidth={1.8} />
        )}
      </Button>
    </SimpleTooltip>
  );
}
