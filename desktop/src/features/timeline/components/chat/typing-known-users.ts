import type { MemberInfo, TimelineEventData, UserProfile } from "@/core/types";

export interface TypingKnownUser {
    display_name: string;
    avatar_url: string | null;
}

interface BuildTypingKnownUsersArgs {
    events: readonly Pick<TimelineEventData, "sender_id" | "sender_name" | "sender_avatar_url">[];
    members: readonly Pick<MemberInfo, "user_id" | "display_name" | "avatar_url">[];
    ownProfile: Pick<UserProfile, "user_id" | "display_name" | "avatar_url"> | null | undefined;
}

function memberDisplayName(userId: string, displayName: string | null | undefined): string {
    return displayName?.trim() || userId;
}

export function buildTypingKnownUsers({
    events,
    members,
    ownProfile,
}: BuildTypingKnownUsersArgs): ReadonlyMap<string, TypingKnownUser> {
    const map = new Map<string, TypingKnownUser>();

    for (const member of members) {
        map.set(member.user_id, {
            display_name: memberDisplayName(member.user_id, member.display_name),
            avatar_url: member.avatar_url || null,
        });
    }

    for (const event of events) {
        const existing = map.get(event.sender_id);
        map.set(event.sender_id, {
            display_name: existing?.display_name || event.sender_name || event.sender_id,
            avatar_url: existing?.avatar_url || event.sender_avatar_url || null,
        });
    }

    if (ownProfile) {
        const existing = map.get(ownProfile.user_id);
        map.set(ownProfile.user_id, {
            display_name: memberDisplayName(
                ownProfile.user_id,
                ownProfile.display_name ?? existing?.display_name,
            ),
            avatar_url: ownProfile.avatar_url || existing?.avatar_url || null,
        });
    }

    return map;
}
