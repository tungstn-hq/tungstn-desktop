import type { ReactNode, Ref, UIEventHandler } from "react";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";

interface SettingsLayoutProps {
  children: ReactNode;
  onContentScroll?: UIEventHandler<HTMLDivElement>;
  scrollAreaRef?: Ref<HTMLDivElement>;
  sidebar: ReactNode;
  sidebarClassName?: string;
}

export function SettingsLayout({
  children,
  onContentScroll,
  scrollAreaRef,
  sidebar,
  sidebarClassName,
}: SettingsLayoutProps) {
  return (
    <div
      className="relative flex h-full min-w-0 overflow-hidden bg-background"
      data-settings-layout
    >
      <aside
        className={cn(
          "flex w-72 shrink-0 flex-col overflow-hidden border-r border-border bg-card",
          sidebarClassName,
        )}
        data-settings-sidebar
      >
        {sidebar}
      </aside>

      <main
        className="@container/settings-main min-w-0 flex-1 overflow-hidden"
        data-settings-main
      >
        <ScrollArea
          ref={scrollAreaRef}
          className="h-full min-w-0 overflow-x-hidden"
          data-scroll-container
          data-scroll-instant
          onScroll={onContentScroll}
        >
          <div className="w-full min-w-0 pb-12">
            {children}
          </div>
        </ScrollArea>
      </main>

      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 bottom-0 z-30 h-12 bg-linear-to-b from-transparent to-background"
        data-settings-bottom-fade
      />
    </div>
  );
}
