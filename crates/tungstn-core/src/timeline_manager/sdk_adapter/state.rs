use matrix_sdk::ruma::events::StateEventContentChange;
use matrix_sdk_ui::timeline::{
    AnyOtherStateEventContentChange, MemberProfileChange, MembershipChange, RoomMembershipChange,
    RoomPinnedEventsChange,
};

pub(super) fn actor_name(sender_id: &str, sender_name: &str, own_user_id: &str) -> String {
    if sender_id == own_user_id {
        "You".to_string()
    } else if sender_name.is_empty() {
        sender_id.to_string()
    } else {
        sender_name.to_string()
    }
}

pub(super) fn member_name(member_id: &str, display_name: Option<String>) -> String {
    display_name.unwrap_or_else(|| member_id.to_string())
}

pub(super) fn with_reason(base: String, reason: Option<&str>) -> String {
    match reason.filter(|reason| !reason.trim().is_empty()) {
        Some(reason) => format!("{base}: {reason}"),
        None => base,
    }
}

fn membership_reason(change: &RoomMembershipChange) -> Option<&str> {
    match change.content() {
        StateEventContentChange::Original { content, .. } => content.reason.as_deref(),
        StateEventContentChange::Redacted(_) => None,
    }
}

pub(super) fn format_membership_change(
    change: &RoomMembershipChange,
    own_user_id: &str,
    sender_id: &str,
    sender_name: &str,
) -> Option<String> {
    let membership_change = change.change()?;
    let member_id = change.user_id().as_str();
    let member = member_name(member_id, change.display_name());
    let actor = actor_name(sender_id, sender_name, own_user_id);
    let member_is_you = member_id == own_user_id;
    let actor_is_you = sender_id == own_user_id;
    let reason = membership_reason(change);

    match membership_change {
        MembershipChange::Joined => Some(if member_is_you {
            "You joined the room".to_string()
        } else {
            format!("{member} joined the room")
        }),
        MembershipChange::Left => Some(if member_is_you {
            "You left the room".to_string()
        } else {
            format!("{member} left the room")
        }),
        MembershipChange::Banned | MembershipChange::KickedAndBanned => Some(with_reason(
            if actor_is_you {
                format!("You banned {member}")
            } else {
                format!("{actor} banned {member}")
            },
            reason,
        )),
        MembershipChange::Unbanned => Some(if actor_is_you {
            format!("You unbanned {member}")
        } else {
            format!("{actor} unbanned {member}")
        }),
        MembershipChange::Kicked => Some(with_reason(
            if actor_is_you {
                format!("You removed {member}")
            } else {
                format!("{actor} removed {member}")
            },
            reason,
        )),
        MembershipChange::Invited => Some(if actor_is_you {
            format!("You invited {member}")
        } else if member_is_you {
            format!("{actor} invited you")
        } else {
            format!("{actor} invited {member}")
        }),
        MembershipChange::InvitationAccepted => Some(if member_is_you {
            "You accepted the invite".to_string()
        } else {
            format!("{member} accepted the invite")
        }),
        MembershipChange::InvitationRejected => Some(if member_is_you {
            "You rejected the invite".to_string()
        } else {
            format!("{member} rejected the invite")
        }),
        MembershipChange::InvitationRevoked => Some(if actor_is_you {
            format!("You revoked {member}'s invite")
        } else {
            format!("{actor} revoked {member}'s invite")
        }),
        MembershipChange::Knocked => Some(if member_is_you {
            "You knocked".to_string()
        } else {
            format!("{member} knocked")
        }),
        MembershipChange::KnockAccepted => Some(if actor_is_you {
            format!("You accepted {member}'s knock")
        } else {
            format!("{actor} accepted {member}'s knock")
        }),
        MembershipChange::KnockRetracted => Some(if member_is_you {
            "You retracted your knock".to_string()
        } else {
            format!("{member} retracted their knock")
        }),
        MembershipChange::KnockDenied => Some(if actor_is_you {
            format!("You denied {member}'s knock")
        } else if member_is_you {
            format!("{actor} denied your knock")
        } else {
            format!("{actor} denied {member}'s knock")
        }),
        MembershipChange::None | MembershipChange::Error | MembershipChange::NotImplemented => None,
    }
}

pub(super) fn format_profile_change(
    change: &MemberProfileChange,
    own_user_id: &str,
) -> Option<String> {
    let member_id = change.user_id().as_str();
    let member_is_you = member_id == own_user_id;
    let displayname_change = change.displayname_change();
    let avatar_url_change = change.avatar_url_change();
    let display_name_changed = displayname_change.is_some();
    let avatar_changed = avatar_url_change.is_some();

    let display_text = displayname_change.map(|change| {
        match (change.old.as_deref(), change.new.as_deref(), member_is_you) {
            (Some(old), Some(new), true) => {
                format!("You changed your display name from {old} to {new}")
            }
            (Some(old), Some(new), false) => {
                format!("{member_id} changed their display name from {old} to {new}")
            }
            (None, Some(new), true) => format!("You set your display name to {new}"),
            (None, Some(new), false) => {
                format!("{member_id} set their display name to {new}")
            }
            (Some(old), None, true) => format!("You removed {old} as your display name"),
            (Some(old), None, false) => {
                format!("{member_id} removed {old} as their display name")
            }
            (None, None, _) => format!("{member_id} changed their display name"),
        }
    });

    let avatar_text = avatar_changed.then(|| {
        if member_is_you {
            "You changed your avatar".to_string()
        } else {
            let member = displayname_change
                .and_then(|change| change.new.clone().or_else(|| change.old.clone()))
                .unwrap_or_else(|| member_id.to_string());
            format!("{member} changed their avatar")
        }
    });

    match (
        display_name_changed,
        avatar_changed,
        display_text,
        avatar_text,
    ) {
        (true, true, Some(display), Some(_)) => Some(format!(
            "{display}\nand changed {} avatar too",
            if member_is_you { "your" } else { "their" }
        )),
        (true, false, Some(display), _) => Some(display),
        (false, true, _, Some(avatar)) => Some(avatar),
        _ => None,
    }
}

fn original_state_content<C>(content: &StateEventContentChange<C>) -> Option<&C>
where
    C: matrix_sdk::ruma::events::StaticStateEventContent + matrix_sdk::ruma::events::RedactContent,
{
    match content {
        StateEventContentChange::Original { content, .. } => Some(content),
        StateEventContentChange::Redacted(_) => None,
    }
}

pub(super) fn format_other_state(
    state: &AnyOtherStateEventContentChange,
    own_user_id: &str,
    sender_id: &str,
    sender_name: &str,
) -> Option<String> {
    let actor = actor_name(sender_id, sender_name, own_user_id);

    match state {
        AnyOtherStateEventContentChange::RoomAvatar(content) => {
            let avatar_url =
                original_state_content(content).and_then(|content| content.url.as_ref());
            Some(if avatar_url.is_some() {
                format!("{actor} changed the room avatar")
            } else {
                format!("{actor} removed the room avatar")
            })
        }
        AnyOtherStateEventContentChange::RoomCreate(_) => Some(format!("{actor} created the room")),
        AnyOtherStateEventContentChange::RoomEncryption(_) => {
            Some("Encryption enabled".to_string())
        }
        AnyOtherStateEventContentChange::RoomName(content) => {
            let name = original_state_content(content).map(|content| content.name.trim());
            Some(match name.filter(|name| !name.is_empty()) {
                Some(name) => format!("{actor} changed the room name to \"{name}\""),
                None => format!("{actor} removed the room name"),
            })
        }
        AnyOtherStateEventContentChange::RoomPinnedEvents(content) => {
            let change = RoomPinnedEventsChange::from(content);
            Some(match change {
                RoomPinnedEventsChange::Added => format!("{actor} pinned a message"),
                RoomPinnedEventsChange::Removed => format!("{actor} unpinned a message"),
                RoomPinnedEventsChange::Changed => format!("{actor} changed the pinned messages"),
            })
        }
        AnyOtherStateEventContentChange::RoomTopic(content) => {
            let topic = original_state_content(content).map(|content| content.topic.trim());
            Some(match topic.filter(|topic| !topic.is_empty()) {
                Some(topic) => format!("{actor} changed the topic to \"{topic}\""),
                None => format!("{actor} removed the topic"),
            })
        }
        AnyOtherStateEventContentChange::RoomCanonicalAlias(content) => {
            let alias = original_state_content(content)
                .and_then(|content| content.alias.as_ref())
                .map(ToString::to_string);
            Some(match alias {
                Some(alias) => format!("{actor} changed the main address to {alias}"),
                None => format!("{actor} removed the main address"),
            })
        }
        AnyOtherStateEventContentChange::RoomThirdPartyInvite(content) => {
            original_state_content(content)
                .map(|content| format!("{actor} invited {}", content.display_name))
        }
        _ => None,
    }
}
