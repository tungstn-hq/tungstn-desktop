import { Check, Copy, RotateCcw, Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useTranslation } from "react-i18next";

export type CopiedSystemShortcutSnippet =
  | "hyprland-lua-global"
  | "hyprland-global"
  | null;

interface SystemShortcutRequestAction {
  visible: boolean;
  pendingApply: boolean;
  disabled: boolean;
  label: string;
  onRequest: () => void;
}

interface SystemShortcutResetAssignmentsAction {
  visible: boolean;
  disabled: boolean;
  onReset: () => void;
}

interface SystemShortcutHyprlandConfigAction {
  visible: boolean;
  hasLuaConfig: boolean;
  hasHyprlangConfig: boolean;
  copiedSnippet: CopiedSystemShortcutSnippet;
  onCopyLua: () => void;
  onCopyHyprlang: () => void;
}

interface SystemShortcutActionsProps {
  request: SystemShortcutRequestAction;
  resetAssignments: SystemShortcutResetAssignmentsAction;
  hyprlandConfig: SystemShortcutHyprlandConfigAction;
}

export function SystemShortcutActions({
  request,
  resetAssignments,
  hyprlandConfig,
}: SystemShortcutActionsProps) {
  const { t } = useTranslation();

  if (
    !request.visible &&
    !resetAssignments.visible &&
    !hyprlandConfig.visible
  ) {
    return null;
  }

  return (
    <div className="flex flex-wrap gap-2">
      {request.visible && (
        <Button
          type="button"
          variant={request.pendingApply ? "default" : "outline"}
          disabled={request.disabled}
          onClick={request.onRequest}
        >
          <Settings2 className="h-4 w-4" />
          {request.label}
        </Button>
      )}
      {resetAssignments.visible && (
        <Button
          type="button"
          variant="ghost"
          className="text-muted-foreground"
          disabled={resetAssignments.disabled}
          onClick={resetAssignments.onReset}
        >
          <RotateCcw className="h-4 w-4" />
          {t("settings.shortcuts.system.resetAssignments", {
            defaultValue: "Reset system assignments",
          })}
        </Button>
      )}
      {hyprlandConfig.visible && (
        <>
          <Button
            type="button"
            variant="outline"
            disabled={!hyprlandConfig.hasLuaConfig}
            onClick={hyprlandConfig.onCopyLua}
          >
            {hyprlandConfig.copiedSnippet === "hyprland-lua-global" ? (
              <Check className="h-4 w-4" />
            ) : (
              <Copy className="h-4 w-4" />
            )}
            {hyprlandConfig.copiedSnippet === "hyprland-lua-global"
              ? t("common.status.copiedToClipboard", {
                  defaultValue: "Copied to clipboard",
                })
              : t("settings.shortcuts.system.copyHyprlandLuaKeybinds", {
                  defaultValue: "Copy Hyprland Lua keybinds",
                })}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={!hyprlandConfig.hasHyprlangConfig}
            onClick={hyprlandConfig.onCopyHyprlang}
          >
            {hyprlandConfig.copiedSnippet === "hyprland-global" ? (
              <Check className="h-4 w-4" />
            ) : (
              <Copy className="h-4 w-4" />
            )}
            {hyprlandConfig.copiedSnippet === "hyprland-global"
              ? t("common.status.copiedToClipboard", {
                  defaultValue: "Copied to clipboard",
                })
              : t("settings.shortcuts.system.copyHyprlandHyprlangKeybinds", {
                  defaultValue: "Copy Hyprlang keybinds",
                })}
          </Button>
        </>
      )}
    </div>
  );
}
