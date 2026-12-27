import { useTranslation } from "react-i18next";
import { StatusPanel } from "@/components/ui/status-panel";
import {
  RoomReplacementActionControl,
  type RoomReplacementAction,
} from "./room-replacement-action";

export function RoomUpgradeBanner({
  replacementAction,
}: {
  replacementAction?: RoomReplacementAction;
}) {
  const { t } = useTranslation();

  return (
    <StatusPanel
      layout="banner"
      variant="warning"
      action={
        replacementAction && (
          <RoomReplacementActionControl action={replacementAction} size="xs" showIcon />
        )
      }
    >
      <span className="font-medium text-foreground">
        {t("timeline.upgrade.oldRoom.title", { defaultValue: "This room has been replaced" })}
      </span>
    </StatusPanel>
  );
}
