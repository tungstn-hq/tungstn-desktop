import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { PanelResizeHandle } from "@/components/ui/panel-resize-handle";

export function RoomSidePanel({
  visible,
  overlayOnly = false,
  onCollapse,
  children,
}: {
  visible: boolean;
  overlayOnly?: boolean;
  onCollapse?: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const visibleClassName = overlayOnly
    ? "absolute inset-0 z-20 flex min-h-0 min-w-0 flex-col bg-background"
    : "absolute inset-0 z-20 flex min-h-0 min-w-0 flex-col border-l border-border bg-background lg:relative lg:w-[var(--panel-size,clamp(18rem,42%,26rem))] lg:max-w-[55%] lg:shrink-0";

  return <div data-room-side-panel="" hidden={!visible}
    className={visible ? visibleClassName : "hidden"}>
    {children}
    {visible && !overlayOnly && <PanelResizeHandle edge="left" min={288} max={560} maxParentFraction={0.55}
      storageKey="layout.roomPanelWidth" className="hidden lg:flex"
      onCollapse={onCollapse}
      label={t("timeline.roomHeader.resizePanel", { defaultValue: "Resize threads and pins panel" })} />}
  </div>;
}
