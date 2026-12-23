import type { ReactNode } from "react";
import type { CommandId } from "@/core/commands/ids";
import { cn } from "@/lib/utils";

type ShortcutRowVariant = "system" | "keyboard";

const rowGridClassNames: Record<ShortcutRowVariant, string> = {
  system:
    "xl:grid-cols-[minmax(18rem,1fr)_minmax(22rem,1.35fr)_2.25rem_2.75rem]",
  keyboard:
    "xl:grid-cols-[minmax(18rem,1fr)_minmax(22rem,1.35fr)_2.25rem_2.25rem]",
};

interface ShortcutRowsHeaderProps {
  variant: ShortcutRowVariant;
  actionLabel: ReactNode;
  keybindLabel: ReactNode;
}

export function ShortcutRowsHeader({
  variant,
  actionLabel,
  keybindLabel,
}: ShortcutRowsHeaderProps) {
  return (
    <div
      className={cn(
        "hidden gap-4 border-b border-border/70 bg-muted/20 px-5 py-3 text-sm font-medium text-muted-foreground xl:grid",
        rowGridClassNames[variant],
      )}
    >
      <div>{actionLabel}</div>
      <div>{keybindLabel}</div>
      <div className="w-9" />
      <div className="w-9" />
    </div>
  );
}

interface ShortcutRowProps {
  isFlashing: boolean;
  children: ReactNode;
}

export function ShortcutRow({ isFlashing, children }: ShortcutRowProps) {
  return (
    <div
      className={cn(
        "border-b border-border/70 px-5 py-4 transition-[background-color,border-color,box-shadow] duration-150 last:border-b-0",
        isFlashing && "border-success/40 bg-success/15 ring-1 ring-success/25",
      )}
    >
      {children}
    </div>
  );
}

interface ShortcutRowMainProps {
  variant: ShortcutRowVariant;
  children: ReactNode;
}

export function ShortcutRowMain({
  variant,
  children,
}: ShortcutRowMainProps) {
  return (
    <div
      className={cn(
        "grid gap-3 xl:items-center",
        rowGridClassNames[variant],
      )}
    >
      {children}
    </div>
  );
}

interface ShortcutRowMetaProps {
  variant: ShortcutRowVariant;
  children: ReactNode;
}

export function ShortcutRowMeta({
  variant,
  children,
}: ShortcutRowMetaProps) {
  return (
    <div
      className={cn(
        "mt-2 grid gap-1 text-sm xl:gap-4",
        rowGridClassNames[variant],
      )}
    >
      {children}
    </div>
  );
}

export function keyboardShortcutRowKey(commandId: CommandId): string {
  return `keyboard:${commandId}`;
}

export function draftKeyboardShortcutRowKey(draftId: string): string {
  return `keyboard-draft:${draftId}`;
}

export function systemShortcutRowKey(commandId: CommandId): string {
  return `system:${commandId}`;
}

export function draftSystemShortcutRowKey(draftId: string): string {
  return `system-draft:${draftId}`;
}
