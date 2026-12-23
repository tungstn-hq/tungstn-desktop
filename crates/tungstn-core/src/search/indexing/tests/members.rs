use std::collections::HashMap;

use super::super::enrich_search_events_with_members;
use super::support::{text_content, timeline_event};

#[test]
fn member_enrichment_overwrites_hits_clears_missing_avatars_and_preserves_misses() {
    let mut events = [
        timeline_event(
            Some("$avatar-hit:example.org"),
            "@avatar:example.org",
            "Fallback Avatar",
            Some("mxc://fallback/avatar"),
            text_content("avatar hit"),
        ),
        timeline_event(
            Some("$avatar-cleared:example.org"),
            "@no-avatar:example.org",
            "Fallback No Avatar",
            Some("mxc://fallback/must-be-cleared"),
            text_content("avatar cleared"),
        ),
        timeline_event(
            Some("$member-miss:example.org"),
            "@missing:example.org",
            "Preserved Fallback",
            Some("mxc://fallback/preserved"),
            text_content("member miss"),
        ),
    ];
    let members = HashMap::from([
        (
            "@avatar:example.org".to_owned(),
            (
                "Resolved Avatar".to_owned(),
                Some("mxc://resolved/avatar".to_owned()),
            ),
        ),
        (
            "@no-avatar:example.org".to_owned(),
            ("Resolved Without Avatar".to_owned(), None),
        ),
    ]);

    enrich_search_events_with_members(&mut events, &members);

    assert_eq!(events[0].sender_name, "Resolved Avatar");
    assert_eq!(
        events[0].sender_avatar_url.as_deref(),
        Some("mxc://resolved/avatar")
    );
    assert_eq!(events[1].sender_name, "Resolved Without Avatar");
    assert_eq!(
        events[1].sender_avatar_url, None,
        "a member hit with no avatar clears the timeline fallback avatar"
    );
    assert_eq!(events[2].sender_name, "Preserved Fallback");
    assert_eq!(
        events[2].sender_avatar_url.as_deref(),
        Some("mxc://fallback/preserved"),
        "a member miss leaves the existing timeline projection untouched"
    );
}
