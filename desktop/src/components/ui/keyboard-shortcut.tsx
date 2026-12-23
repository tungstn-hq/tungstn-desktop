import type { ReactNode } from "react";
import { ArrowBigUp, ChevronUp, Command, MousePointerClick, Option } from "lucide-react";
import { cn } from "@/lib/utils";

interface KeyboardShortcutProps {
  shortcut: string | null | undefined;
  platform?: string;
  className?: string;
}

export function KeyboardShortcut({
  shortcut,
  platform,
  className,
}: KeyboardShortcutProps) {
  if (!shortcut) {
    return <KeyboardKey className={className}>Unbound</KeyboardKey>;
  }

  return (
    <span
      className={cn(
        "inline-flex shrink-0 flex-wrap items-center justify-end gap-1",
        className,
      )}
    >
      {parseShortcutParts(shortcut, platform).map((part, index) => (
        <KeyboardKey key={`${part.label}:${index}`} ariaLabel={part.ariaLabel}>
          {part.icon}
          <span className="translate-y-[0.5px]">{part.label}</span>
        </KeyboardKey>
      ))}
    </span>
  );
}

interface KeyboardKeyProps {
  children: ReactNode;
  ariaLabel?: string;
  className?: string;
}

export function KeyboardKey({
  children,
  ariaLabel,
  className,
}: KeyboardKeyProps) {
  return (
    <kbd
      aria-label={ariaLabel}
      className={cn(
        "inline-flex h-6 min-w-6 items-center justify-center gap-1 rounded-[3px] border border-border bg-muted px-1.5 text-center align-middle font-mono text-xs font-semibold leading-none text-muted-foreground shadow-[inset_0_-1px_0_rgba(0,0,0,0.14)] [&>svg]:block [&>svg]:shrink-0 [&>svg]:-translate-y-[0.5px]",
        className,
      )}
    >
      {children}
    </kbd>
  );
}

interface ShortcutPart {
  label: string;
  ariaLabel?: string;
  icon?: ReactNode;
}

function parseShortcutParts(
  shortcut: string,
  platform = navigator.platform,
): ShortcutPart[] {
  const normalized = shortcut
    .replaceAll("<", "")
    .replaceAll(">", "+")
    .replace(/\+$/, "");

  return normalized
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => formatShortcutPart(part, platform));
}

function formatShortcutPart(part: string, platform: string): ShortcutPart {
  const isMac = /Mac|iPhone|iPad|iPod/.test(platform);
  const hyprlandMouseButton = parseHyprlandMouseButton(part);
  const partLower = part.toLowerCase();

  if (
    partLower === "mod" ||
    partLower === "command" ||
    partLower === "cmdorctrl" ||
    partLower === "commandorcontrol"
  ) {
    return isMac
      ? {
          label: "Cmd",
          ariaLabel: "Command",
          icon: <Command className="h-3 w-3" aria-hidden="true" />,
        }
      : {
          label: "Ctrl",
          ariaLabel: "Control",
          icon: <ChevronUp className="h-3 w-3" aria-hidden="true" />,
        };
  }
  if (partLower === "meta" || partLower === "super" || partLower === "logo") {
    return isMac
      ? {
          label: "Cmd",
          ariaLabel: "Command",
          icon: <Command className="h-3 w-3" aria-hidden="true" />,
        }
      : {
          label: "Super",
          ariaLabel: "Super",
          icon: <Command className="h-3 w-3" aria-hidden="true" />,
        };
  }
  if (partLower === "control" || partLower === "ctrl" || partLower === "primary") {
    return {
      label: "Ctrl",
      ariaLabel: "Control",
      icon: <ChevronUp className="h-3 w-3" aria-hidden="true" />,
    };
  }
  if (partLower === "shift") {
    return {
      label: "Shift",
      ariaLabel: "Shift",
      icon: <ArrowBigUp className="h-3 w-3" aria-hidden="true" />,
    };
  }
  if (partLower === "alt" || partLower === "option") {
    return isMac
      ? {
          label: "Opt",
          ariaLabel: "Option",
          icon: <Option className="h-3 w-3" aria-hidden="true" />,
        }
      : {
          label: "Alt",
          icon: <Option className="h-3 w-3" aria-hidden="true" />,
        };
  }
  if (partLower === "plus") return { label: "+", ariaLabel: "Plus" };
  if (partLower === "space") {
    return { label: "Space", ariaLabel: "Space" };
  }
  if (part === "Return") {
    return { label: "Enter", ariaLabel: "Enter" };
  }
  if (part === "ArrowDown" || part === "Down") {
    return { label: "↓", ariaLabel: "Down" };
  }
  if (part === "ArrowUp" || part === "Up") {
    return { label: "↑", ariaLabel: "Up" };
  }
  if (part === "ArrowLeft" || part === "Left") {
    return { label: "←", ariaLabel: "Left" };
  }
  if (part === "ArrowRight" || part === "Right") {
    return { label: "→", ariaLabel: "Right" };
  }
  if (part === "MouseLeft") {
    return {
      label: "LMB",
      ariaLabel: "Left mouse button",
      icon: <MousePointerClick className="h-3 w-3" aria-hidden="true" />,
    };
  }
  if (part === "MouseMiddle") {
    return {
      label: "MMB",
      ariaLabel: "Middle mouse button",
      icon: <MousePointerClick className="h-3 w-3" aria-hidden="true" />,
    };
  }
  if (part === "MouseRight") {
    return {
      label: "RMB",
      ariaLabel: "Right mouse button",
      icon: <MousePointerClick className="h-3 w-3" aria-hidden="true" />,
    };
  }
  if (part === "MouseBack") {
    return {
      label: "Mouse Back",
      ariaLabel: "Mouse back button",
      icon: <MousePointerClick className="h-3 w-3" aria-hidden="true" />,
    };
  }
  if (part === "MouseForward") {
    return {
      label: "Mouse Forward",
      ariaLabel: "Mouse forward button",
      icon: <MousePointerClick className="h-3 w-3" aria-hidden="true" />,
    };
  }
  if (/^MouseButton\d+$/.test(part)) {
    return {
      label: part.replace("MouseButton", "Mouse "),
      ariaLabel: part.replace("MouseButton", "Mouse button "),
      icon: <MousePointerClick className="h-3 w-3" aria-hidden="true" />,
    };
  }
  if (hyprlandMouseButton) return hyprlandMouseButton;

  return { label: part.length === 1 ? part.toUpperCase() : part };
}

function parseHyprlandMouseButton(part: string): ShortcutPart | null {
  const match = /^mouse:(\d+)$/i.exec(part);
  if (!match) return null;
  const button = Number(match[1]);
  const icon = <MousePointerClick className="h-3 w-3" aria-hidden="true" />;
  switch (button) {
    case 272:
      return { label: "LMB", ariaLabel: "Left mouse button", icon };
    case 273:
      return { label: "RMB", ariaLabel: "Right mouse button", icon };
    case 274:
      return { label: "MMB", ariaLabel: "Middle mouse button", icon };
    case 275:
      return { label: "Mouse Back", ariaLabel: "Mouse back button", icon };
    case 276:
      return {
        label: "Mouse Forward",
        ariaLabel: "Mouse forward button",
        icon,
      };
    default:
      return Number.isInteger(button)
        ? {
            label: `Mouse ${button - 272}`,
            ariaLabel: `Mouse button ${button - 272}`,
            icon,
          }
        : null;
  }
}
