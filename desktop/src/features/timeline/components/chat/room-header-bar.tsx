import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function RoomHeaderBar({
  children,
  roomId,
  className,
}: {
  children: ReactNode;
  roomId?: string;
  className?: string;
}) {
  return (
    <header
      data-room-header={roomId}
      className={cn(
        "flex h-14 shrink-0 items-center gap-3 border-b border-border px-3 py-1",
        className,
      )}
    >
      {children}
    </header>
  );
}

export function RoomHeaderLeading({ children }: { children: ReactNode }) {
  return <div className="flex min-w-0 flex-1 items-center gap-2.5">{children}</div>;
}

export function RoomHeaderTitle({ children }: { children: ReactNode }) {
  return <h2 className="min-w-0 truncate text-base font-semibold text-foreground">{children}</h2>;
}
