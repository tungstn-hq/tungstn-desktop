//! Other-state event description contracts.

use matrix_sdk::ruma::{
    events::{
        StateEventContentChange,
        room::{
            name::RoomNameEventContent, pinned_events::RoomPinnedEventsEventContent,
            topic::RoomTopicEventContent,
        },
    },
    owned_event_id,
};
use matrix_sdk_ui::timeline::AnyOtherStateEventContentChange;

use super::super::format_other_state;

const OWN_USER_ID: &str = "@me:example.org";

#[test]
fn room_name_and_topic_copy_preserves_self_actor_and_blank_removal_rules() {
    let named = AnyOtherStateEventContentChange::RoomName(StateEventContentChange::Original {
        content: RoomNameEventContent::new(" Tungstn ".to_owned()),
        prev_content: None,
    });
    assert_eq!(
        format_other_state(&named, OWN_USER_ID, OWN_USER_ID, "Ignored").as_deref(),
        Some("You changed the room name to \"Tungstn\"")
    );

    let unnamed = AnyOtherStateEventContentChange::RoomName(StateEventContentChange::Original {
        content: RoomNameEventContent::new(" \t ".to_owned()),
        prev_content: None,
    });
    assert_eq!(
        format_other_state(&unnamed, OWN_USER_ID, "@alice:example.org", "Alice").as_deref(),
        Some("Alice removed the room name")
    );

    let topic = AnyOtherStateEventContentChange::RoomTopic(StateEventContentChange::Original {
        content: RoomTopicEventContent::new(" Matrix clients ".to_owned()),
        prev_content: None,
    });
    assert_eq!(
        format_other_state(&topic, OWN_USER_ID, "@alice:example.org", "").as_deref(),
        Some("@alice:example.org changed the topic to \"Matrix clients\"")
    );

    let empty_topic =
        AnyOtherStateEventContentChange::RoomTopic(StateEventContentChange::Original {
            content: RoomTopicEventContent::new(String::new()),
            prev_content: None,
        });
    assert_eq!(
        format_other_state(&empty_topic, OWN_USER_ID, "@alice:example.org", "Alice").as_deref(),
        Some("Alice removed the topic")
    );
}

#[test]
fn pinned_event_copy_preserves_added_removed_and_changed_distinctions() {
    let added =
        AnyOtherStateEventContentChange::RoomPinnedEvents(StateEventContentChange::Original {
            content: RoomPinnedEventsEventContent::new(vec![owned_event_id!("$one:example.org")]),
            prev_content: None,
        });
    assert_eq!(
        format_other_state(&added, OWN_USER_ID, "@alice:example.org", "Alice").as_deref(),
        Some("Alice pinned a message")
    );

    let removed =
        AnyOtherStateEventContentChange::RoomPinnedEvents(StateEventContentChange::Original {
            content: RoomPinnedEventsEventContent::new(Vec::new()),
            prev_content: Some(
                RoomPinnedEventsEventContent::new(vec![owned_event_id!("$one:example.org")]).into(),
            ),
        });
    assert_eq!(
        format_other_state(&removed, OWN_USER_ID, OWN_USER_ID, "Ignored").as_deref(),
        Some("You unpinned a message")
    );

    let changed =
        AnyOtherStateEventContentChange::RoomPinnedEvents(StateEventContentChange::Original {
            content: RoomPinnedEventsEventContent::new(vec![owned_event_id!("$two:example.org")]),
            prev_content: Some(
                RoomPinnedEventsEventContent::new(vec![owned_event_id!("$one:example.org")]).into(),
            ),
        });
    assert_eq!(
        format_other_state(&changed, OWN_USER_ID, "@alice:example.org", "Alice").as_deref(),
        Some("Alice changed the pinned messages")
    );
}

#[test]
fn unsupported_other_state_content_has_no_specialized_copy() {
    let custom = AnyOtherStateEventContentChange::_Custom {
        event_type: "com.example.custom".to_owned(),
    };

    assert_eq!(
        format_other_state(&custom, OWN_USER_ID, "@alice:example.org", "Alice"),
        None
    );
}
