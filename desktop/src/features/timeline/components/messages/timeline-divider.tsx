import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";

function calendarDay(date: Date): number {
    // Use local calendar fields, so a 23- or 25-hour day counts as one day.
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

export function useTimelineDateLabels() {
    const { i18n } = useTranslation();
    const locale = i18n.resolvedLanguage ?? i18n.language;
    const [today, setToday] = useState(() => calendarDay(new Date()));

    useEffect(() => {
        let timer: number;
        function update() {
            window.clearTimeout(timer);
            const now = new Date();
            setToday(calendarDay(now));
            const nextMidnight = new Date(now);
            nextMidnight.setHours(24, 0, 0, 0);
            timer = window.setTimeout(update, nextMidnight.getTime() - now.getTime());
        }
        update();
        window.addEventListener("focus", update);
        document.addEventListener("visibilitychange", update);
        return () => {
            window.clearTimeout(timer);
            window.removeEventListener("focus", update);
            document.removeEventListener("visibilitychange", update);
        };
    }, []);

    return useMemo(() => {
        const full = new Intl.DateTimeFormat(locale, { dateStyle: "long" });
        const weekday = new Intl.DateTimeFormat(locale, { weekday: "long" });
        const relative = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
        const dayHeading = (days: number) => {
            const label = relative.format(days, "day");
            return label.charAt(0).toLocaleUpperCase(locale) + label.slice(1);
        };
        const todayHeading = dayHeading(0);
        const yesterdayHeading = dayHeading(-1);
        return (timestamp: number) => {
            const age = today - calendarDay(new Date(timestamp));
            const fullDate = full.format(timestamp);
            let label = fullDate;
            if (age === 0) label = todayHeading;
            else if (age === 1) label = yesterdayHeading;
            else if (age >= 2 && age <= 6) label = weekday.format(timestamp);
            return { label, fullDate };
        };
    }, [locale, today]);
}

interface TimelineDividerProps {
    date?: { label: string; fullDate: string };
    markerId?: string;
    scrollToken?: string;
}

export function TimelineDivider({ date, markerId, scrollToken }: TimelineDividerProps) {
    const { t } = useTranslation();
    const unread = markerId !== undefined;
    const name = date && unread
        ? t("timeline.markers.newMessagesOnDate", { defaultValue: "New messages, {{date}}", date: date.fullDate })
        : date?.fullDate ?? t("timeline.markers.newMessages", { defaultValue: "New messages" });
    const line = cn("h-px min-w-0 flex-1", unread ? "bg-destructive" : "bg-border/60");

    return (
        <li data-scroll-tokens={scrollToken} data-read-marker-id={markerId} data-timeline-read-marker={unread || undefined}>
            <div
                role="separator"
                aria-label={name}
                className={cn("mx_TimelineSeparator min-h-8 items-center px-4 py-1.5",
                    date ? "grid grid-cols-[minmax(0,1fr)_fit-content(58%)_minmax(0,1fr)] gap-x-2" : "flex")}
            >
                <span aria-hidden="true" className={line} />
                {date && (
                    <span aria-hidden="true" title={date.fullDate} className="min-w-0 text-center text-xs font-medium wrap-anywhere text-muted-foreground">
                        {date.label}
                    </span>
                )}
                <span aria-hidden="true" className="flex min-w-0 items-center justify-end">
                    {date && <span className={line} />}
                    {unread && (
                        <span className="max-w-full rounded-sm bg-destructive px-1 text-center text-[10px] leading-4 font-bold wrap-anywhere text-destructive-foreground">
                            {t("timeline.markers.newBadge", { defaultValue: "NEW" })}
                        </span>
                    )}
                </span>
            </div>
        </li>
    );
}
