import type { LucideIcon } from "lucide-react";

export interface ContextActionItem {
    kind: "item";
    id: string;
    label: string;
    icon?: LucideIcon;
    disabled?: boolean;
    variant?: "default" | "destructive";
    onSelect: () => void;
}

export interface ContextActionSeparator {
    kind: "separator";
    id: string;
}

export type ContextAction = ContextActionItem | ContextActionSeparator;
