import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import type { SpaceSummary } from "@/core/types";
import type { DialogView, JoinAccessMode } from "../add-room-dialog.model";
import { ActionButtonLabel } from "./action-button-label";

export function AddRoomDialogFooter({
  activeView,
  activeSpace,
  isSubmitting,
  address,
  selectedExistingId,
  joinAccessMode = "preview",
  onClose,
  onCreate,
  onJoin,
  onAddExisting,
}: {
  activeView: DialogView;
  activeSpace: SpaceSummary | null;
  isSubmitting: boolean;
  address: string;
  selectedExistingId: string | null;
  joinAccessMode?: JoinAccessMode;
  onClose: () => void;
  onCreate: () => void;
  onJoin: () => void;
  onAddExisting: () => void;
}) {
  const { t } = useTranslation();

  if (activeView === "create") {
    return (
      <>
        <Button type="button" variant="ghost" onClick={onClose} disabled={isSubmitting}>
          {t("common.actions.cancel", { defaultValue: "Cancel" })}
        </Button>
        <Button type="button" onClick={onCreate} disabled={isSubmitting}>
          <ActionButtonLabel loading={isSubmitting} label={t("common.actions.create", { defaultValue: "Create" })} />
        </Button>
      </>
    );
  }

  if (activeView === "join") {
    const joinLabels: Record<JoinAccessMode, string> = {
      blocked: t("roomList.actions.join", { defaultValue: "Join" }),
      join: t("roomList.actions.join", { defaultValue: "Join" }),
      knock: t("roomList.actions.requestAccess", { defaultValue: "Request Access" }),
      pending: t("roomList.actions.cancelRequest", { defaultValue: "Cancel Request" }),
      preview: t("roomList.actions.checkAccess", { defaultValue: "Check Access" }),
    };
    const joinLabel = joinLabels[joinAccessMode];
    const joinVariant = joinAccessMode === "pending" ? "destructive-outline" : "default";

    return (
      <>
        <Button type="button" variant="ghost" onClick={onClose} disabled={isSubmitting}>
          {t("common.actions.cancel", { defaultValue: "Cancel" })}
        </Button>
        <Button
          type="button"
          variant={joinVariant}
          onClick={onJoin}
          disabled={isSubmitting || !address.trim() || joinAccessMode === "blocked"}
        >
          <ActionButtonLabel loading={isSubmitting} label={joinLabel} />
        </Button>
      </>
    );
  }

  if (activeSpace) {
    return (
      <>
        <Button type="button" variant="ghost" onClick={onClose} disabled={isSubmitting}>
          {t("common.actions.cancel", { defaultValue: "Cancel" })}
        </Button>
        <Button type="button" onClick={onAddExisting} disabled={isSubmitting || !selectedExistingId}>
          <ActionButtonLabel loading={isSubmitting} label={t("roomList.actions.addToSpace", { defaultValue: "Add to Space" })} />
        </Button>
      </>
    );
  }

  return null;
}
