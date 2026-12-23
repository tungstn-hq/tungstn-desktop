import { toast } from "sonner";
import { openUploadPicker } from "@/core/platform/upload-files";
import { useId, useState, type ChangeEvent, type RefObject } from "react";
import { Loader2, Plus } from "lucide-react";
import { SimpleTooltip } from "@/components/ui/tooltip";

interface ComposerAttachmentPickerProps {
  label: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  multiple?: boolean;
  accept?: string;
  disabled?: boolean;
  busy?: boolean;
  className?: string;
  onFiles: (files: File[]) => void;
  onChange: (event: ChangeEvent<HTMLInputElement>) => void;
}

export function ComposerAttachmentPicker({ label, inputRef, multiple, accept, disabled, busy, className, onFiles, onChange }: ComposerAttachmentPickerProps) {
  const id = useId();
  const [focused, setFocused] = useState(false);
  return <>
    <input id={id} ref={inputRef} type="file" multiple={multiple} accept={accept} disabled={disabled}
      className="peer sr-only" aria-label={label} onFocus={() => setFocused(true)}
      onClick={event => openUploadPicker(event, "attachment", onFiles, message => toast.error(message))}
      onBlur={() => setFocused(false)} onChange={onChange} />
    <SimpleTooltip content={label} open={focused} onOpenChange={setFocused}>
      <label htmlFor={id} aria-label={label}
        className={`inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-none hover:bg-accent hover:text-accent-foreground peer-focus-visible:outline-none peer-focus-visible:ring-1 peer-focus-visible:ring-ring peer-disabled:cursor-wait peer-disabled:opacity-50 ${className ?? ""}`}>
        {busy ? <Loader2 className="size-5 animate-spin" aria-hidden="true" /> : <Plus className="size-5" aria-hidden="true" />}
      </label>
    </SimpleTooltip>
  </>;
}
