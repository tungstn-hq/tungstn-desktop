import { Users } from "lucide-react";
import { useTranslation } from "react-i18next";
import { MemberList } from "./member-list";
import { PanelResizeHandle } from "@/components/ui/panel-resize-handle";

export function ChatMembersPanels({
    clientId,
    compactClassName,
    compactOpen,
    onCollapse,
    onExpand,
    roomId,
    sidebarAvailable = false,
    sidebarOpen,
}: {
    clientId: string;
    compactClassName: string;
    compactOpen: boolean;
    onCollapse?: () => void;
    onExpand?: () => void;
    roomId: string;
    sidebarAvailable?: boolean;
    sidebarOpen: boolean;
}) {
    const { t } = useTranslation();

    return (
        <>
            {compactOpen && (
                <section className={`relative flex h-(--panel-size,auto) max-h-[40dvh] shrink-0 flex-col border-b border-border bg-card/95 shadow-sm ${compactClassName}`}>
                    <div className="flex h-7 shrink-0 items-center gap-2 px-3">
                        <div className="flex min-w-0 items-center gap-2">
                            <Users className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                            <h2 className="truncate text-xs font-semibold text-foreground">
                                {t("timeline.chat.members", { defaultValue: "Members" })}
                            </h2>
                        </div>
                    </div>
                    <MemberList
                        clientId={clientId}
                        roomId={roomId}
                        density="compact"
                        className="min-h-0 w-full flex-1 shrink border-l-0 bg-transparent"
                    />
                    <PanelResizeHandle edge="bottom" min={92} max={288} storageKey="layout.membersHeight"
                        onCollapse={onCollapse}
                        label={t("timeline.members.resizeHeight", { defaultValue: "Resize member list height" })} />
                </section>
            )}

            {(sidebarOpen || sidebarAvailable) && (
                <div
                    className={
                        sidebarOpen
                            ? "relative hidden w-(--panel-size,15rem) shrink-0 border-l border-border lg:flex"
                            : "relative hidden w-1.5 shrink-0 lg:flex"
                    }
                >
                    {sidebarOpen && <MemberList clientId={clientId} roomId={roomId} className="w-full border-l-0" />}
                    <PanelResizeHandle
                        edge="left"
                        min={192}
                        max={288}
                        storageKey="layout.membersWidth"
                        collapsed={!sidebarOpen}
                        onCollapse={onCollapse}
                        onExpand={onExpand}
                        className={sidebarOpen ? undefined : "left-0 w-full justify-end"}
                        label={sidebarOpen
                            ? t("timeline.members.resizeWidth", { defaultValue: "Resize member list width" })
                            : t("timeline.members.expandWidth", { defaultValue: "Expand member list" })}
                    />
                </div>
            )}
        </>
    );
}
