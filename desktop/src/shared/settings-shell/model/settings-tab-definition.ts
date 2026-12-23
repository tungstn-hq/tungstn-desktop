import type { ComponentType } from "react";
import type { LucideIcon } from "lucide-react";

export interface SettingsTabDefinition<TContext extends object, TId extends string = string> {
  description?: { key: string; defaultValue: string };
  id: TId;
  labelKey: string;
  labelDefault: string;
  icon: LucideIcon;
  order: number;
  isVisible?: (context: TContext) => boolean;
  isEnabled?: (context: TContext) => boolean;
  Component: ComponentType<TContext>;
}
