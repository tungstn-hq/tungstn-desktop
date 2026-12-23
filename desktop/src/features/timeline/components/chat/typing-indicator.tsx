import type { MemberInfo } from "@/core/types";
import { Avatar } from "@/components/ui/avatar";

const TYPING_COLORS = [
    "#6366f1", "#8b5cf6", "#ec4899", "#f43f5e",
    "#f97316", "#22c55e", "#14b8a6", "#3b82f6",
];

function typingColorFor(s: string): string {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
    return TYPING_COLORS[h % TYPING_COLORS.length] ?? TYPING_COLORS[0]!;
}

interface TypingIndicatorProps {
    clientId: string;
    userIds: string[];
    knownUsers: ReadonlyMap<string, Pick<MemberInfo, "display_name" | "avatar_url">>;
}

export function TypingIndicator({ clientId, userIds, knownUsers }: TypingIndicatorProps) {
    if (userIds.length === 0) return null;

    const displayedUsers = userIds.map((id) => {
        const known = knownUsers.get(id);
        return { userId: id, displayName: known?.display_name ?? id, avatarUrl: known?.avatar_url ?? null };
    });

    const avatarsToShow = displayedUsers.slice(0, 3);

    const label =
        displayedUsers.length === 1
            ? `${displayedUsers[0]!.displayName} is typing`
            : displayedUsers.length === 2
                ? `${displayedUsers[0]!.displayName} and ${displayedUsers[1]!.displayName} are typing`
                : `${displayedUsers[0]!.displayName} and ${displayedUsers.length - 1} others are typing`;

    return (
        <div className="flex h-4 min-w-0 items-center gap-1.5 overflow-hidden">
            <div className="flex h-3 shrink-0 items-center pl-1" aria-hidden="true">
                {avatarsToShow.map((user, i) => {
                    const initial = user.displayName.slice(0, 1).toUpperCase();
                    return (
                        <div
                            key={user.userId}
                            className="relative flex h-3 w-3 shrink-0 items-center justify-center leading-none"
                            style={{
                                marginLeft: i > 0 ? "-4px" : 0,
                                zIndex: avatarsToShow.length - i,
                            }}
                        >
                            <Avatar
                                size="xs"
                                userId={user.userId}
                                src={user.avatarUrl}
                                alt={user.displayName}
                                fallback={initial}
                                fallbackColor={typingColorFor(user.userId)}
                                clientId={clientId}
                                className="!size-3 !leading-none ring-1 ring-background after:!border-0 [&_[data-slot=avatar-fallback]]:!text-xs"
                            />
                        </div>
                    );
                })}
            </div>

            <p className="min-w-0 truncate text-xs leading-3 text-muted-foreground">{label}</p>

            <div className="flex shrink-0 items-center gap-px" aria-hidden="true">
                {([0, 1, 2] as const).map((i) => (
                    <span
                        key={i}
                        className="inline-block h-1 w-1 rounded-full bg-muted-foreground animate-bounce"
                        style={{ animationDelay: `${i * 150}ms` }}
                    />
                ))}
            </div>
        </div>
    );
}
