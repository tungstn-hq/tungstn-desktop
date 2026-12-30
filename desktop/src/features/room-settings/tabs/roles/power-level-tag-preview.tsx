import * as React from "react";
import { useMemo, type CSSProperties } from "react";
import { User } from "lucide-react";
import { useTranslation } from "react-i18next";
import { normalizeHexColor } from "@/components/ui/color-picker";
import type { PowerLevelTagIcon as TagIconDto } from "@/core/types";
import { readableUsernameColors } from "@/features/profile";
import { PowerLevelTagIcon, powerLevelTagBadgeStyle } from "@/features/room-members";

export interface RolePreviewColors {
  nameColor: string | null;
  badgeBg: string | null;
  badgeFg: string | null;
  adjustedForContrast: boolean;
}

export function resolveRolePreviewColors(
  hex: string | null,
  chatBackgrounds: readonly string[],
): RolePreviewColors {
  const normalized = hex ? normalizeHexColor(hex) : null;
  if (!normalized) {
    return {
      nameColor: null,
      badgeBg: null,
      badgeFg: null,
      adjustedForContrast: false,
    };
  }

  const badgeStyle = powerLevelTagBadgeStyle(normalized);
  const readable = chatBackgrounds.length > 0
    ? readableUsernameColors([normalized], chatBackgrounds)
    : null;
  const resolvedNameColor = readable?.[0] ?? normalized;
  const adjustedForContrast =
    readable !== null && resolvedNameColor.toUpperCase() !== normalized;

  return {
    nameColor: resolvedNameColor,
    badgeBg: typeof badgeStyle?.backgroundColor === "string" ? badgeStyle.backgroundColor : null,
    badgeFg: typeof badgeStyle?.color === "string" ? badgeStyle.color : null,
    adjustedForContrast,
  };
}

export function applyRolePreviewCssVars(
  element: HTMLElement | null,
  hex: string | null,
  chatBackgrounds: readonly string[],
): void {
  if (!element) return;
  const resolved = resolveRolePreviewColors(hex, chatBackgrounds);

  if (resolved.nameColor) {
    element.style.setProperty("--preview-name-color", resolved.nameColor);
  } else {
    element.style.removeProperty("--preview-name-color");
  }

  if (resolved.badgeBg) {
    element.style.setProperty("--preview-badge-bg", resolved.badgeBg);
  } else {
    element.style.removeProperty("--preview-badge-bg");
  }

  if (resolved.badgeFg) {
    element.style.setProperty("--preview-badge-fg", resolved.badgeFg);
  } else {
    element.style.removeProperty("--preview-badge-fg");
  }
}

export interface RolePreviewStripProps {
  clientId: string;
  name: string;
  color: string | null;
  icon: TagIconDto | null;
  chatBackgrounds: readonly string[];
}

export const RolePreviewStrip = React.memo(
  React.forwardRef<HTMLDivElement, RolePreviewStripProps>(
    function RolePreviewStrip({ clientId, name, color, icon, chatBackgrounds }, ref) {
      const { t } = useTranslation();

      const resolved = useMemo(
        () => resolveRolePreviewColors(color, chatBackgrounds),
        [chatBackgrounds, color],
      );

      const previewStyle = useMemo<CSSProperties>(() => {
        const vars: Record<string, string> = {};
        if (resolved.nameColor) vars["--preview-name-color"] = resolved.nameColor;
        if (resolved.badgeBg) vars["--preview-badge-bg"] = resolved.badgeBg;
        if (resolved.badgeFg) vars["--preview-badge-fg"] = resolved.badgeFg;
        return vars as CSSProperties;
      }, [resolved.badgeBg, resolved.badgeFg, resolved.nameColor]);

      const sampleName = t("roomSettings.roleNames.preview.sampleName", {
        defaultValue: "Username",
      });
      const roleLabel =
        name.trim()
        || t("roomSettings.roleNames.preview.placeholderName", {
          defaultValue: "Role name",
        });

      return (
        <div
          ref={ref}
          data-slot="role-preview"
          aria-label={t("roomSettings.roleNames.preview.label", {
            defaultValue: "Role preview",
          })}
          className="flex items-center justify-between gap-4 rounded-xl border border-border/70 bg-background/50 px-3.5 py-2.5"
          style={previewStyle}
        >
          <div className="flex min-w-0 flex-col gap-1.5">
            <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              {t("roomSettings.roleNames.preview.chatLabel", { defaultValue: "Chat" })}
            </span>
            <div className="flex min-h-6 min-w-0 items-center gap-2">
              <span
                aria-hidden="true"
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
              >
                <User className="size-3.5" aria-hidden="true" />
              </span>
              <span
                data-slot="role-preview-name"
                className="truncate text-sm font-medium"
                style={{ color: "var(--preview-name-color, var(--color-foreground))" }}
              >
                {sampleName}
              </span>
              {icon && (
                <PowerLevelTagIcon
                  clientId={clientId}
                  icon={icon}
                  className="size-4"
                />
              )}
            </div>
          </div>

          <div className="flex shrink-0 flex-col items-end gap-1.5">
            <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
              {t("roomSettings.roleNames.preview.badgeLabel", { defaultValue: "Badge" })}
            </span>
            <div className="flex min-h-6 items-center">
              <span
                data-slot="role-preview-badge"
                className="inline-flex max-w-[11rem] shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium"
                style={{
                  backgroundColor: "var(--preview-badge-bg, var(--color-secondary))",
                  color: "var(--preview-badge-fg, var(--color-secondary-foreground))",
                }}
              >
                {icon && (
                  <PowerLevelTagIcon
                    clientId={clientId}
                    icon={icon}
                    className="size-3.5"
                  />
                )}
                <span className="truncate">{roleLabel}</span>
              </span>
            </div>
          </div>
        </div>
      );
    },
  ),
);
RolePreviewStrip.displayName = "RolePreviewStrip";
