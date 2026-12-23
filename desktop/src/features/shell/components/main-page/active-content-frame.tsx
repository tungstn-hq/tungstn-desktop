import type { ReactNode } from "react";

interface ActiveContentFrameProps {
    content: ReactNode;
    loadingContent?: ReactNode;
    presentationPending: boolean;
}

/**
 * Keeps the committed content DOM at a stable position while urgent destination
 * chrome is painted over it. The coordinator can then replace content in its
 * deferred render without paying old-timeline removal cost in the urgent commit.
 */
export function ActiveContentFrame({
    content,
    loadingContent,
    presentationPending,
}: ActiveContentFrameProps) {
    return (
        <div className="relative flex h-full min-h-0 min-w-0 flex-1 overflow-hidden">
            <div
                aria-hidden={presentationPending ? "true" : undefined}
                className={presentationPending
                    ? "pointer-events-none absolute inset-0 flex opacity-0"
                    : "flex h-full min-h-0 min-w-0 flex-1"}
                inert={presentationPending || undefined}
            >
                {content}
            </div>
            {presentationPending && loadingContent && (
                <div className="absolute inset-0 flex">
                    {loadingContent}
                </div>
            )}
        </div>
    );
}
