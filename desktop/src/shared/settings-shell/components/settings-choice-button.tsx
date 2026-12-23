import { Check, type LucideIcon } from "lucide-react";
import { ChoiceCardButton } from "@/components/ui/choice-card-button";

interface SettingsChoiceButtonProps {
  label: string;
  description: string;
  icon: LucideIcon;
  selected: boolean;
  disabled?: boolean;
  showCheck?: boolean;
  onClick: () => void;
}

export function SettingsChoiceButton({
  label, description, icon: Icon, selected, disabled, showCheck, onClick,
}: SettingsChoiceButtonProps) {
  return (
    <ChoiceCardButton
      className="rounded-xl px-5 py-4 data-[selected=false]:border-border/70 data-[selected=false]:bg-card"
      contentAlignment="start"
      selected={selected}
      disabled={disabled}
      onClick={onClick}
    >
      <span aria-hidden="true" className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-accent text-accent-foreground">
        <Icon className="size-3.5" />
      </span>
      <span className="min-w-0 flex-1 text-left">
        <span className="block break-words text-sm font-medium leading-snug text-foreground">{label}</span>
        <span className="mt-1 block break-words text-xs text-muted-foreground">{description}</span>
      </span>
      {showCheck && (
        <span aria-hidden="true" className="mt-0.5 size-4 shrink-0">
          {selected && <Check className="size-4" />}
        </span>
      )}
    </ChoiceCardButton>
  );
}
