import { useRef, useState, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

export interface RoleChoice {
  value: number;
  label: string;
  icon?: ReactNode;
  color?: string | null;
}

interface RoleChoiceDialogProps {
  trigger: string;
  triggerLabel?: string;
  fallbackFocus?: RefObject<HTMLElement | null>;
  title: string;
  description: string;
  current: number;
  currentLabel: string;
  choices: RoleChoice[];
  applyLabel: string;
  disabled: boolean;
  warningForValue?: (value: number) => string | null;
  onApply: (value: number) => Promise<void>;
}

export function RoleChoiceDialog({
  trigger,
  triggerLabel,
  fallbackFocus,
  title,
  description,
  current,
  currentLabel,
  choices,
  applyLabel,
  disabled,
  warningForValue,
  onApply,
}: RoleChoiceDialogProps) {
  const { t } = useTranslation();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<number | null>(null);
  const [original, setOriginal] = useState(current);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changedElsewhere = open && original !== current;
  const canApply = !disabled && !pending && !changedElsewhere && draft !== current
    && choices.some((choice) => choice.value === draft);
  const selectionWarning = draft !== null && draft !== current && warningForValue
    ? warningForValue(draft)
    : null;

  async function apply() {
    if (!canApply || draft === null) return;
    setPending(true);
    setError(null);
    try {
      await onApply(draft);
      setOpen(false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => {
      if (pending) return;
      setOpen(next);
      if (next) {
        setOriginal(current);
        setDraft(current);
        setError(null);
      }
    }}>
      <DialogTrigger asChild>
        <Button ref={triggerRef} variant="outline" size="sm" disabled={disabled} aria-label={triggerLabel ?? title}>{trigger}</Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] w-[min(28rem,95vw)] overflow-y-auto" onCloseAutoFocus={(event) => {
        // Promoting a peer to our own level can remove the change-role button.
        if (fallbackFocus?.current?.isConnected && (!triggerRef.current?.isConnected || triggerRef.current.disabled)) {
          event.preventDefault();
          fallbackFocus.current.focus();
        }
      }}>
        <DialogHeader>
          <DialogTitle className="wrap-anywhere">{title}</DialogTitle>
          <DialogDescription className="wrap-anywhere">{description}</DialogDescription>
        </DialogHeader>
        <p className="mb-3 text-sm font-medium">
          {t("roomPeople.current", { defaultValue: "Currently {{value}}", value: currentLabel })}
        </p>
        <RadioGroup aria-label={title} value={String(draft)} onValueChange={(value) => setDraft(Number(value))} disabled={pending || disabled}>
          {choices.map((choice) => (
            <label key={choice.value} className="flex items-center gap-3 rounded-md px-2 py-1.5 text-sm">
              <RadioGroupItem value={String(choice.value)} aria-label={choice.label} />
              {choice.icon}
              <span className="min-w-0 truncate">{choice.label}</span>
            </label>
          ))}
        </RadioGroup>
        {selectionWarning && (
          <p role="alert" className="mt-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground">
            {selectionWarning}
          </p>
        )}
        {changedElsewhere && (
          <p role="status" className="mt-3 text-sm">{t("roomPeople.changed", {
            defaultValue: "This setting changed while you were editing. Close and reopen it to review the current value.",
          })}</p>
        )}
        {error && <p role="alert" className="mt-3 wrap-anywhere text-sm text-destructive">{error}</p>}
        <DialogFooter className="mt-5">
          <DialogClose asChild>
            <Button variant="ghost" disabled={pending}>{t("common.actions.cancel", { defaultValue: "Cancel" })}</Button>
          </DialogClose>
          <Button disabled={!canApply} onClick={() => void apply()}>
            {pending ? t("common.actions.saving", { defaultValue: "Saving..." }) : applyLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
