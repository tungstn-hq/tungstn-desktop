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

export interface ContextActionLabel {
    kind: "label";
    id: string;
    label: string;
}

export interface ContextActionRadioOption {
    value: string;
    label: string;
    icon?: LucideIcon;
    disabled?: boolean;
}

export interface ContextActionRadioGroup {
    kind: "radio-group";
    id: string;
    value: string;
    onValueChange: (value: string) => void;
    options: ContextActionRadioOption[];
}

export interface ContextActionSubmenu {
    kind: "submenu";
    id: string;
    label: string;
    icon?: LucideIcon;
    badge?: string;
    disabled?: boolean;
    contentClassName?: string;
    items: ContextAction[];
}

export type ContextAction =
    | ContextActionItem
    | ContextActionSeparator
    | ContextActionLabel
    | ContextActionRadioGroup
    | ContextActionSubmenu;
