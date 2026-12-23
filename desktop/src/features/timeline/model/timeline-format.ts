const TIMELINE_FORMAT_CACHE_LIMIT = 2_000;

const dayMonthYearFormatter = new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "2-digit",
    year: "2-digit",
});
const timeFormatter = new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
});

const timestampCache = new Map<number, string>();
const timeCache = new Map<number, string>();

function getCachedFormat(cache: Map<number, string>, timestamp: number, format: () => string): string {
    const cached = cache.get(timestamp);
    if (cached !== undefined) return cached;

    const value = format();
    cache.set(timestamp, value);
    if (cache.size > TIMELINE_FORMAT_CACHE_LIMIT) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
    }
    return value;
}

export function formatTimelineTimestamp(timestamp: number): string {
    return getCachedFormat(timestampCache, timestamp, () => {
        const date = new Date(timestamp);
        if (Number.isNaN(date.getTime())) return "";

        const dayMonthYear = dayMonthYearFormatter.format(date);
        const time = formatTimelineTime(timestamp);

        return `${dayMonthYear}, ${time}`;
    });
}

export function formatTimelineTime(timestamp: number): string {
    return getCachedFormat(timeCache, timestamp, () => {
        const date = new Date(timestamp);
        if (Number.isNaN(date.getTime())) return "";

        return timeFormatter.format(date);
    });
}
