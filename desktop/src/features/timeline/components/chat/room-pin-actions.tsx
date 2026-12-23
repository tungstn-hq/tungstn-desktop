import { createContext, useContext, useMemo, type ReactNode } from "react";
import { LoaderCircle, Pin, PinOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { SimpleTooltip } from "@/components/ui/tooltip";
import { useRoomPins } from "./hooks/use-room-pins";

interface RoomPinState extends ReturnType<typeof useRoomPins> {
  canEdit: boolean;
  membership: ReadonlySet<string> | null;
}
const RoomPinsContext = createContext<RoomPinState | null>(null);

export function RoomPinsProvider({ clientId, roomId, canEdit, panelOpen, panelVisible, children }: {
  clientId: string; roomId: string; canEdit: boolean; panelOpen: boolean; panelVisible: boolean; children: ReactNode;
}) {
  const { t } = useTranslation();
  const pins = useRoomPins(clientId, roomId, canEdit || panelOpen, panelOpen, () => {
    if (!panelVisible) toast.error(t("timeline.pins.writeFailed", { defaultValue: "Could not update pinned messages. Check your permissions and try again." }));
  });
  const membership = useMemo(() => pins.state.ids && new Set(pins.state.ids), [pins.state.ids]);
  return <RoomPinsContext.Provider value={{ ...pins, canEdit, membership }}>{children}</RoomPinsContext.Provider>;
}

export function useRoomPinsContext() {
  return useContext(RoomPinsContext);
}

export function RoomPinAction({ eventId }: { eventId: string }) {
  const pins = useRoomPinsContext();
  const { t } = useTranslation();
  if (!pins?.canEdit || !pins.membership || !eventId.startsWith("$") || eventId.length < 2) return null;
  const pinned = pins.membership.has(eventId);
  const label = pinned ? t("timeline.pins.unpin", { defaultValue: "Unpin message" })
    : t("timeline.pins.pin", { defaultValue: "Pin message" });
  const busy = pins.state.pendingId === eventId;
  const Icon = busy ? LoaderCircle : pinned ? PinOff : Pin;
  return <SimpleTooltip content={label}>
    <Button type="button" variant="ghost" size="icon-sm" className="h-7 w-7 shrink-0" data-pin-action={eventId}
      aria-label={label} aria-busy={busy || undefined} aria-disabled={pins.state.pendingId !== null || undefined}
      onClick={() => { if (!pins.state.pendingId) pins.setPinned(eventId, !pinned); }}>
      <Icon aria-hidden="true" className={busy ? "size-3.5 motion-safe:animate-spin" : "size-3.5"} />
    </Button>
  </SimpleTooltip>;
}
