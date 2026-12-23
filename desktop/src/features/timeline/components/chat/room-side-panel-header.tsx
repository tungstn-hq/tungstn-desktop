import type { ReactNode, RefObject } from "react";
import { Pin, Spool, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { RoomHeaderBar, RoomHeaderLeading, RoomHeaderTitle } from "./room-header-bar";

export function RoomSidePanelHeader({ title, children, closeLabel, closeRef, onClose, pins }: {
  title: string;
  children?: ReactNode;
  closeLabel: string;
  closeRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  pins?: boolean;
}) {
  const Icon = pins ? Pin : Spool;
  return <RoomHeaderBar>
    <RoomHeaderLeading>
      <Icon aria-hidden="true" strokeWidth={1.75} className="size-5 shrink-0 text-muted-foreground" />
      <RoomHeaderTitle>{title}</RoomHeaderTitle>
    </RoomHeaderLeading>
    {children}
    <Button ref={closeRef} type="button" size="icon-md" variant="ghost" aria-label={closeLabel}
      data-close-pins={pins || undefined} onClick={onClose}><X className="size-5" aria-hidden="true" /></Button>
  </RoomHeaderBar>;
}
