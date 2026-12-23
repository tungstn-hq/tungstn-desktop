import { useEffect, useState } from "react";
import { WifiOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getOnlineStatus, subscribeToOnlineStatus } from "@/lib/online-status";

export function useOnlineStatus(): boolean {
    const [isOnline, setIsOnline] = useState(getOnlineStatus);
    useEffect(() => subscribeToOnlineStatus(setIsOnline), []);
    return isOnline;
}

export function OfflineBanner() {
    const { t } = useTranslation();

    return (
        <div className="flex items-center gap-3 border-b border-destructive/20 bg-destructive/10 px-4 py-2">
            <WifiOff className="h-4 w-4 shrink-0 text-destructive" />
            <p className="text-sm font-medium text-destructive">
                {t("shell.offlineBanner", {
                    defaultValue: "No internet connection — messages will not load or send until you reconnect.",
                })}
            </p>
        </div>
    );
}
