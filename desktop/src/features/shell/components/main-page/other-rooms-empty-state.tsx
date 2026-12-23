import { Inbox, Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

export function OtherRoomsEmptyState({ onJoinClick }: { onJoinClick: () => void }) {
    const { t } = useTranslation();

    return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-8 text-center">
            <Inbox className="mb-4 h-12 w-12 text-muted-foreground/35" />
            <h1 className="text-lg font-semibold text-foreground">
                {t("roomList.otherRooms.empty.title", { defaultValue: "Other rooms" })}
            </h1>
            <p className="mt-2 max-w-md text-sm leading-6 text-muted-foreground">
                {t("roomList.otherRooms.empty.description", {
                    defaultValue: "Rooms that are not part of a space appear here.",
                })}
            </p>
            <Button
                type="button"
                onClick={onJoinClick}
                className="mt-5 gap-2"
            >
                <Plus className="h-4 w-4" />
                {t("roomList.sidebar.joinOrCreate", { defaultValue: "Join or Create" })}
            </Button>
        </div>
    );
}
