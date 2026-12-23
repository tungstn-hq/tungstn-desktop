import { Link2, Plus, Search, type LucideIcon } from "lucide-react";
import { useRef, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { SpaceSummary } from "@/core/types";
import { cn } from "@/lib/utils";
import type { DialogView } from "../add-room-dialog.model";

interface ToolbarTab {
  id: DialogView;
  label: string;
  icon: LucideIcon;
}

export interface SelectViewOptions {
  preserveTabFocus?: boolean;
}

export function AddRoomDialogToolbar({
  activeView,
  activeSpace,
  disabled = false,
  onSelectView,
}: {
  activeView: DialogView;
  activeSpace: SpaceSummary | null;
  disabled?: boolean;
  onSelectView: (view: DialogView, options?: SelectViewOptions) => void;
}) {
  const { t } = useTranslation();
  const tabRefs = useRef<Partial<Record<DialogView, HTMLButtonElement | null>>>({});

  const tabs: ToolbarTab[] = [
    {
      id: "create",
      label: t("roomList.addRoom.toolbar.create", { defaultValue: "Create" }),
      icon: Plus,
    },
    {
      id: "join",
      label: t("roomList.addRoom.toolbar.joinByAddress", { defaultValue: "Join by Address" }),
      icon: Search,
    },
  ];

  if (activeSpace) {
    tabs.push({
      id: "existing",
      label: t("roomList.addRoom.toolbar.existingRoom", { defaultValue: "Existing Room" }),
      icon: Link2,
    });
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (disabled) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") {
      nextIndex = (currentIndex + 1) % tabs.length;
    } else if (event.key === "ArrowLeft") {
      nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = tabs.length - 1;
    }

    if (nextIndex === null) return;
    event.preventDefault();
    const nextTab = tabs[nextIndex];
    if (!nextTab) return;
    onSelectView(nextTab.id, { preserveTabFocus: true });
    tabRefs.current[nextTab.id]?.focus();
  };

  return (
    <div
      role="tablist"
      aria-label={t("roomList.addRoom.toolbar.label", { defaultValue: "Dialog mode" })}
      className={cn(
        "mt-3 grid w-full items-center gap-1 rounded-xl bg-muted/60 p-1",
        activeSpace ? "grid-cols-3" : "grid-cols-2",
      )}
    >
      {tabs.map((tab, index) => {
        const Icon = tab.icon;
        const isActive = activeView === tab.id;
        return (
          <Button
            key={tab.id}
            ref={(node) => {
              tabRefs.current[tab.id] = node;
            }}
            type="button"
            role="tab"
            id={`add-room-tab-${tab.id}`}
            aria-selected={isActive}
            aria-controls={`add-room-panel-${tab.id}`}
            tabIndex={isActive ? 0 : -1}
            size="sm"
            variant={isActive ? "secondary" : "ghost"}
            disabled={disabled}
            className={cn(
              "h-8 w-full min-w-0 rounded-lg px-3 text-xs",
              isActive && "ring-1 ring-border",
            )}
            onClick={() => onSelectView(tab.id)}
            onKeyDown={(event) => handleKeyDown(event, index)}
          >
            <Icon aria-hidden="true" className="h-3.5 w-3.5" />
            <span className="truncate">{tab.label}</span>
          </Button>
        );
      })}
    </div>
  );
}
